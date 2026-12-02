# Execution Plan & Task Record — Unit 118: Diff-Aware Galaxy Cluster, Sector, Zone, Gate & Highway Topology Check (`KennyG1990/X4_Forge#157` Gap #5 & `#90`)

**Task:** Extend `shared/highwayEndpoints.ts` and `scripts/x4highway-check.ts` to compose `<diff>` map overlays in dependency order and validate cluster, sector, zone, jump-gate, and highway topology across base, DLC, and mod map files
**Lane:** FULL | **Status:** VERIFIED

---

## BASELINE
- **Revision:** `0d06996b7e32bbfba826bbd844b02a4d1bf6a33d` (`main` on `KennyG1990/X4_Forge`, clean except protected release-metadata dirty files `vscode-extension/CHANGELOG.md`, `vscode-extension/package.json`, `vscode-extension/release-notes.json`).
- **Existing Behavior:** `shared/highwayEndpoints.ts` (`#90` v1) checks highway macros, `entrypoint`/`exitpoint`, and highway endpoint paths across supplied `maps/**/*.xml`, skipping all `<diff>` documents (`diffDocuments: 9` on X4 `9.00` base + DLC `171` map docs, leaving `complete: false`), and does not validate cluster, sector, zone containment, macro classes, or inter-cluster `ref="destination"` jump gates. `npm run test:highway-endpoints` was not yet wired into `.github/workflows/quality.yml`.
- **Rollback:** `git restore` touched files (`shared/highwayEndpoints.ts`, `scripts/x4highway-check.ts`, `.github/workflows/quality.yml`, `docs/CAPABILITY-GAP.md`) and remove `docs/plans/2026-12-01-galaxy-topology-and-diff-check.md`.

---

## RECONCILE
- **Resources searched:**
  - `shared/highwayEndpoints.ts` (`checkHighwayEndpoints`, `runHighwayEndpointsSelftest`, `HighwayReport`, `HighwayFindingCode`)
  - `scripts/x4highway-check.ts` (`npm run highway:check`, `npm run test:highway-endpoints`)
  - `shared/x4XmlDiff.ts` (`simulateXmlDiff`)
  - `shared/contentManifestIdentity.ts` (`contentManifestIdentityFromRoot`, `readExtensionDependencies`, `orderExtensionDependencies`)
  - `src/components/GalaxyMapView.tsx` & `server.ts` (`GET /api/agent/galaxy-map`, `discoverOfficialDlcOrder` in `src/lib/referenceOverlay.ts`)
  - X4 `9.00` unpacked `maps/` + `extensions/*/maps/` (`171` map XML documents: `9` DLC `<diff>` files including `galaxy.xml` in Split/Terran/Pirate/Boron/Timelines/Mini_01 and `demo_clusters.xml` in Split/Terran/Boron; `224` clusters, `252` sectors, `1,076` zones, `169` jump gates, `124` highways).
- **Corpus reconciliation findings (`[REPRODUCED]`):**
  - Dependency-ordered `<diff>` simulation across the `171` X4 `9.00` map documents yields `9` applied diffs, `0` failed diffs, `6` historical `DIFF_SELECTOR_ZERO` notices inside `ego_dlc_terran` and `ego_dlc_boron` `demo_clusters.xml`, `0` cluster/sector/zone/gate errors, and `0` highway warnings (`21` existing `galaxy.highway_zone_connection_unknown` info items).
  - Mapping `DIFF_SELECTOR_ZERO` during map composition to `galaxy.diff_selector_unmatched` (`info`) prevents false warnings on official DLC `demo_clusters.xml` while still surfacing malformed `<diff>` selectors as `galaxy.diff_apply_failed` (`warning`).
- **Existing infrastructure reused:** `simulateXmlDiff`, `contentManifestIdentityFromRoot`, `readExtensionDependencies`, `orderExtensionDependencies`, `resolveXsdConfig`.
- **Couplings checked:**
  - `shared/highwayEndpoints.ts` stays pure TypeScript (`@xmldom/xmldom` + `./x4XmlDiff` only; `0` Node built-in imports).
  - No changes to `config/durable-writers.json`, `config/action-receipt-coverage.json`, `config/forge-route-dispositions.json`, or `src/lib/forgeCapabilities.ts`.
- **Capability-map delta:** No capability-map delta (`src/lib/forgeCapabilities.ts` inventory unchanged).

---

## PLAN
- **Bounded Unit:** Extend `shared/highwayEndpoints.ts` with dependency-ordered `<diff>` composition, origin attribution, cluster/sector/zone containment & class checks, and bidirectional jump-gate path/zone/connection checks; expand selftests (`9 -> 16`); update `scripts/x4highway-check.ts` with manifest dependency ordering, `--json`, and optional local corpus gate in `--selftest`; wire `npm run test:highway-endpoints` into `.github/workflows/quality.yml` and update `docs/CAPABILITY-GAP.md`.
- **Out of scope:** New HTTP API routes, Studio Galaxy Map UI edits, `#43` sector editor integration, or changing advisory severity into blocking build errors.
- **Acceptance criteria:**
  1. `runHighwayEndpointsSelftest()` passes `16/16` checks covering all 9 original highway checks plus valid cluster/sector/zone/gate topology, missing macros, class mismatch, broken gates, `<diff>` overlay attribution, malformed `<diff>`, and `DIFF_SELECTOR_ZERO` info reporting.
  2. Running `npm run test:highway-endpoints` against the X4 `9.00` unpacked base + official DLC corpus verifies `complete === true`, `appliedDiffDocuments >= 9`, `checkedClusters >= 200`, `checkedSectors >= 200`, `checkedZones >= 1000`, `checkedGates >= 150`, `checkedHighways >= 120`, and `0` warnings.
  3. CI `Quality` runs `npm run test:highway-endpoints` cleanly without local X4 corpus (`skipped (no local corpus)`).
- **Required validation & negative checks:**
  - `npm run test:highway-endpoints` (both with live X4 `9.00` corpus and unset env CI mode)
  - `npm run typecheck`, `npm run lint -- --max-warnings 600`, `npm run test:writers`, `npm run test:action-receipt-coverage`, `npm run test:capabilities`, `npm run test:product-copy`, `npm run precommit:check`, `npm run test:oracles`, `npm run build`, `vscode-extension` `build` + `stage-app` + `probe-app`, and hosted CI `Quality`.
- **Evidence paths:** `docs/plans/2026-12-01-galaxy-topology-and-diff-check.md`, `docs/CAPABILITY-GAP.md`.

---

## IMPLEMENT
- **`shared/highwayEndpoints.ts`:** Imported `simulateXmlDiff` (`./x4XmlDiff`), kept `0` Node built-in imports, implemented dependency-ordered `<diff>` map composition across matching logical `maps/...` paths with `macroOrigins` / `connectionOrigins` attribution, extended `HighwayFindingCode` and `HighwayReport` (`appliedDiffDocuments`, `unappliedDiffDocuments`, `checkedClusters`, `checkedSectors`, `checkedZones`, `checkedGates`), added cluster/sector/zone macro resolution and `class` validation, added 4-segment `ClusterConn/SectorConn/ZoneConn/GateConn` jump-gate endpoint checks (`ref="destination"`), mapped `DIFF_SELECTOR_ZERO` during composition to `galaxy.diff_selector_unmatched` (`info`) and failed diffs to `galaxy.diff_apply_failed` (`warning`), and expanded `runHighwayEndpointsSelftest()` from `9` to `16` checks.
- **`scripts/x4highway-check.ts`:** Ordered `extensions/*` subfolders using `contentManifestIdentity.ts` (`contentManifestIdentityFromRoot`, `readExtensionDependencies`, `orderExtensionDependencies(..., false)`), added `--json`, expanded summary output metrics, and added optional local unpacked corpus assertions in `--selftest` when `resolveXsdConfig().x4ReferenceExists` has `maps/` (cleanly skipped when absent in CI).
- **`.github/workflows/quality.yml` & `docs/CAPABILITY-GAP.md`:** Wired `npm run test:highway-endpoints` into hosted CI `Quality` and updated Capability Gap row 4 + gap #5 summary.

---

## VALIDATE
- `npm run test:highway-endpoints` (local X4 9.00 corpus configured via `X4_REFERENCE_ROOT`): exit `0` — `highway-endpoints selftest: 16/16 (corpus=docs=171 diffs=9 clusters=224 sectors=252 zones=1076 gates=169 highways=124 warnings=0 complete=true)`.
- `npm run test:highway-endpoints` (CI mode, unset env): exit `0` — `highway-endpoints selftest: 16/16 (corpus=skipped (no local corpus))`.
- `npm run typecheck`: exit `0`.
- `npm run lint -- --max-warnings 600`: exit `0` (`0` errors).
- `npm run test:writers`: exit `0` (`[durable-writer audit selftest] 31/31`, `[durable-writer audit] PASS`, `durableWrite selftest: 8/8`).
- `npm run test:action-receipt-coverage`: exit `0` (`147` routes, `74` surfaces).
- `npm run test:capabilities`: exit `0` (`119` capabilities, `412` routes).
- `npm run test:product-copy`: exit `0` (`7` shipped roots, `0` banned mentions).
- `npm run test:mcp-capabilities`: exit `0` (verified standalone after transient stall at tail of attempt 1 under nested `precommit:check`).
- `npm run precommit:check` (retry): exit `0`.
- `npm run test:oracles`: exit `0` (`[oracle-sweep] 136/136 green`).
- `npm run build` + `vscode-extension` `build` + `stage-app` + `probe-app`: exit `0` (`[staged-app-probe] 33/33 PASS`).

---

## REVIEW
- Load-order `<diff>` composition & origin attribution -> **done (evidenced)** (`runHighwayEndpointsSelftest()` checks 14-16 + X4 9.00 corpus `diffs=9 complete=true`).
- Cluster, sector, zone containment & class checks -> **done (evidenced)** (`runHighwayEndpointsSelftest()` checks 10-12 + X4 9.00 `clusters=224 sectors=252 zones=1076 warnings=0`).
- Jump-gate path/zone/connection checks -> **done (evidenced)** (`runHighwayEndpointsSelftest()` checks 10 & 13 + X4 9.00 `gates=169 warnings=0`).
- Highway checks & selftest checks 1-9 -> **done (evidenced)** (`16/16` + X4 9.00 `highways=124 warnings=0`).
- **Fresh-eyes check:** `shared/highwayEndpoints.ts` has `0` Node built-in imports; `config/durable-writers.json` and route registries unchanged; unrelated dirty release-metadata files untouched.

---

## CLOSE
- **Status:** `VERIFIED` (Unit 118 / `#90` + `#157` gap #5 topology validation; keeping `#90` and `#157` open pending Studio UI/API wiring or remaining gap tracker items `#13`/`#43`/`#154`).
- **Suggested commit title:** `Extend galaxy topology check to diffs, clusters, sectors, zones, and gates (#90, #157)`

---

## AAR
- **Triggers:**
  1. Attempt 1 of `npm run precommit:check` stalled for >10 minutes at the end of `scripts/mcp-capability-selftest.ts` after printing its final pass JSON line; running `npm run test:mcp-capabilities` standalone passed cleanly and retry of `npm run precommit:check` exited `0`.
  2. During lingering test cleanup, a `Win32_Process` `CommandLine` regex without `Name -eq 'node.exe'` matched the invoking `pwsh.exe` command line itself (`-1` exit).
- **Sustain:** Prototyping the `<diff>` overlay composition and XPath/path probes directly against the unpacked X4 `9.00` base + 6 DLC map files surfaced the 6 `DIFF_SELECTOR_ZERO` notices in `ego_dlc_terran` and `ego_dlc_boron` `demo_clusters.xml` before writing production code, preventing false warnings on official DLCs.
- **Improve work/approach:** When inspecting or reaping lingering Node test processes on Windows, ALWAYS filter explicitly by `$_.Name -eq 'node.exe'` and exclude the invoking shell process identifier so the PowerShell host never matches its own command line.
- **Improve tools:** No tool code modified; keeping `shared/highwayEndpoints.ts` pure TS made cross-validation against synthetic fixtures and real X4 `9.00` data instantaneous.
- **Highest-risk evidenced weakness:** Occasional tail hangs when `precommit:check` invokes `mcp-capability-selftest` under heavy sequential load; verified standalone `test:mcp-capabilities` + clean `precommit:check` retry.
- **Lessons banked:** Official DLC `demo_clusters.xml` `<diff>` overlays emit benign `DIFF_SELECTOR_ZERO` notices when conditional selectors target alternate demo cluster components; surface those as `info` (`galaxy.diff_selector_unmatched`) rather than `warning` so official X4 `9.00` data lints at `0` warnings with `complete=true`.

