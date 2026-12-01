# Unit 109 — Headless Forge Start, `aliveAt` Heartbeat, & Clean Discovery on Exit (`#163`)

Task: Add periodic `aliveAt` heartbeat updates and liveness inspection to instance discovery (`src/lib/instanceDiscovery.ts`), wire heartbeat & synchronous exit/crash discovery cleanup across `server.ts`, `vscode-extension/src/sidecarSupervisor.ts`, and `vscode-extension/src/extension.ts`, add `aliveAt`-aware candidate prioritization + `--headless [--exit-on-stdin-eof]` serve mode to `vscode-extension/src/mcpBootstrap.ts`, document headless CI/agent invocation in `AGENT-USING-THE-FORGE.md` + `README.md`, and extend `scripts/mcp-cold-bootstrap.selftest.ts` (`#163`).
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:**
  1. `src/lib/instanceDiscovery.ts`: add `aliveAt` field (`INSTANCE_HEARTBEAT_INTERVAL_MS = 10_000`, `INSTANCE_HEARTBEAT_STALE_MS = 45_000`), env-configurable `resolveHeartbeatIntervalMs` / `resolveHeartbeatStaleMs`, `touchInstanceHeartbeat`, `startInstanceHeartbeat`, `inspectInstanceRecord` (`ok` / `missing` / `dead_pid` / `stale_heartbeat`), stamp `aliveAt` in `publishInstance`, and extend `runInstanceDiscoverySelftest()` while keeping raw `fs` call counts (`rmSync: 5`, `mkdtempSync: 1`) unchanged via `writeRestricted` (`atomicWriteFile`).
  2. `server.ts`: include `aliveAt` in `publicForgeIdentity()`, start `startInstanceHeartbeat` on startup when `published`, and stop the heartbeat cleanly inside `releaseDiscovery` across IPC parent loss, `exit`, `SIGINT`, `SIGTERM`, and `SIGHUP`.
  3. `vscode-extension/src/sidecarSupervisor.ts` & `vscode-extension/src/extension.ts`: preload dynamic `../../src/lib/instanceDiscovery.js` (`pidAlive`/`unpublishInstance`, zero extra raw `fs` calls) in `sidecarSupervisor.ts` so both `server.once('exit')` and `process.once('exit')` clear dead discovery synchronously; make `extension.ts` `deactivate()` await bounded sidecar retirement (`<= 2500ms`) and run best-effort `pruneDeadInstances()`.
  4. `vscode-extension/src/mcpBootstrap.ts` + `AGENT-USING-THE-FORGE.md` + `README.md`: prioritize fresh-`aliveAt` live discovery candidates (annotating stale `aliveAt` on failed probes), add `--headless` / `--serve` (`--exit-on-stdin-eof`) and `--help` to `out/mcp-bootstrap.js` with zero raw `fs` writes, and document `--exec`, `--headless`, and `latest.json` discovery.
  5. `scripts/mcp-cold-bootstrap.selftest.ts`: add `heartbeat_aliveAt_refreshes_and_stale_detected`, `kill_sidecar_cleans_discovery_immediately`, and `headless_start_and_validate_roundtrip` (`10/10`). (`config/durable-writers.json` stays unchanged because `touchInstanceHeartbeat` reuses `atomicWriteFile` and `config/action-receipt-coverage.json` hashes durable-writer owner lists.)
- **Authoritative references:**
  - Owning issue: `https://github.com/KennyG1990/X4_Forge/issues/163` (FF-14 follow-up; related `#53`).
  - Product boundary (R18 / `#30`): no standalone end-user CLI package; extend `out/mcp-bootstrap.js`.
  - `no capability-map delta`; `0` raw `fs.*` writes in `vscode-extension/src/*`; `0` route schema changes.
- **Out of scope:** Changing `pruneDeadInstances()` to delete disk records for live-process busy sidecars (`#153`), adding capabilities/routes, or touching pre-existing dirty `vscode-extension/` release metadata.
- **Risks & rollback:**
  - Risk: `config/durable-writers.json` <-> `config/action-receipt-coverage.json` policy bundle hash mismatch (`ACTION_RECEIPT_POLICY_BUNDLE_DURABLE_OWNER_DRIFT`) or CommonJS/ESM interop under extension `tsc`; mitigated by delegating heartbeat writes through `writeRestricted`, preloading `../../src/lib/instanceDiscovery.js` via typed dynamic `import()`, and leaving `config/durable-writers.json` unchanged.
  - Rollback target: `829e22e286889682afd94613c5ce3a15e0efa1e9`.

## BASELINE
- **Revision:** `829e22e286889682afd94613c5ce3a15e0efa1e9` (`main == origin/main`), preserving pre-existing dirty `vscode-extension/` files untouched.

## RECONCILE
- **Resources searched:** `src/lib/instanceDiscovery.ts`, `server.ts`, `vscode-extension/src/sidecarSupervisor.ts`, `vscode-extension/src/extension.ts`, `vscode-extension/src/mcpBootstrap.ts`, `scripts/mcp-cold-bootstrap.selftest.ts`, `config/durable-writers.json`, `config/action-receipt-coverage.json`, `AGENT-USING-THE-FORGE.md`, `README.md`.
- **Capability-map delta:** `no capability-map delta`.

## IMPLEMENT
- `src/lib/instanceDiscovery.ts`: Added `INSTANCE_HEARTBEAT_INTERVAL_MS`, `INSTANCE_HEARTBEAT_STALE_MS`, `InstanceRecord.aliveAt`, `InstanceLivenessVerdict`, `resolveHeartbeatIntervalMs`, `resolveHeartbeatStaleMs`, `inspectInstanceRecord`, `touchInstanceHeartbeat`, `startInstanceHeartbeat`, `publishInstance` `aliveAt` stamping, and selftest assertions.
- `server.ts`: Preserved `publicForgeIdentity()`'s exact five-key shape (`{ portNumber/processId/startedAt/mode/version? }`) for staged sidecar probe compatibility, started `startInstanceHeartbeat` when discovery publishes (updating `aliveAt` in disk discovery files), and stopped heartbeat inside `releaseDiscovery` across all exit/signal/parent-loss handlers.
- `vscode-extension/src/sidecarSupervisor.ts`: Preloaded dynamic `../../src/lib/instanceDiscovery.js` (`pidAlive`/`unpublishInstance`) with structural typing so both `server.once('exit')` and synchronous `process.once('exit')` invoke `cleanupChildDiscovery()`.
- `vscode-extension/src/extension.ts`: Made `deactivate()` `async`, awaiting bounded (`<= 2500ms`) sidecar retirement and running best-effort `pruneDeadInstances()`.
- `vscode-extension/src/mcpBootstrap.ts`: Added `isCandidateHeartbeatFresh`, sorted live discovery candidates by `aliveAt` freshness, preserved `aliveAt` from disk discovery records on `discoverLiveForgeInstance` & `spawnOwnedColdSidecar`, annotated stale `aliveAt` on rejected probes, and added `--headless` / `--serve` (`--exit-on-stdin-eof`) and `--help`.
- `AGENT-USING-THE-FORGE.md` & `README.md`: Documented `latest.json` + `aliveAt` discovery and headless `--exec` / `--headless` invocations.
- `scripts/mcp-cold-bootstrap.selftest.ts`: Added 3 end-to-end checks (`10/10`).

## VALIDATE
- `npm run test:writers`: exit `0` (`31/31` audit selftest, `PASS`, `8/8` `durableWrite`).
- `npm run test:action-receipt-coverage`: exit `0` (`147` routes, `74` surfaces).
- `npm run build` & `npm run build --prefix vscode-extension`: exit `0` (`[build-ext] OK`).
- `npm run stage-app --prefix vscode-extension` & `npm run probe-app --prefix vscode-extension`: exit `0` (`[staged-app-probe] 33/33 PASS`, including `public identity agrees with the staged host discovery`).
- `npm run test:mcp-cold-bootstrap`: exit `0` (`10/10 PASS`, including `heartbeat_aliveAt_refreshes_and_stale_detected`, `kill_sidecar_cleans_discovery_immediately` via `SIGKILL`, and `headless_start_and_validate_roundtrip` with positive + negative controls).
- `npm run test:extension-backend-liveness`: exit `0` (`7/7`).
- `npm run test:extension-backend-recovery`: exit `0` (`39/39 allPassed=true`).
- `npm run test:extension-mcp-lifecycle`: exit `0` (`5/5 passed`).
- `npm run typecheck`: exit `0`.
- `npm run lint -- --max-warnings 600`: exit `0` (`0` errors, `573` pre-existing warnings).
- `npm run test:capabilities`: exit `0` (`119` capabilities, `412` routes).
- `npm run test:product-copy`: exit `0` (`7` roots, `0` banned mentions).
- `npm run test:routes`: exit `0` (`846/846 PASS`).
- `npm run precommit:check`: exit `0` (`[precommit] OK`).
- `npm run test:oracles`: exit `0` (`136/136 green`, including `/agent/instance-discovery-selftest` and `/agent/parent-liveness-selftest`).

## REVIEW
- Point-by-point vs `#163`:
  1. Remove or cleanly retire discovery file on exit / abrupt sidecar kill -> `done (evidenced)` (`server.ts`, `sidecarSupervisor.ts`, `extension.ts`, `kill_sidecar_cleans_discovery_immediately` `PASS`)
  2. `aliveAt` heartbeat field distinguishing live vs stale/reused process id -> `done (evidenced)` (`instanceDiscovery.ts`, `server.ts`, `mcpBootstrap.ts`, `heartbeat_aliveAt_refreshes_and_stale_detected` `PASS`)
  3. Documented headless start for CI and agents -> `done (evidenced)` (`mcpBootstrap.ts --headless` / `--exec`, `AGENT-USING-THE-FORGE.md`, `README.md`, `headless_start_and_validate_roundtrip` `PASS`)

## CLOSE
- **Status:** `VERIFIED`
- **Remaining risks / deferred work:** None in Unit 109 scope (monitor CI `Quality` on `main`).
- **Suggested commit title:** `feat(discovery): add instance aliveAt heartbeat, synchronous exit cleanup, and headless serve mode (#163)`

## AAR
- **Triggers:** Extension `tsc` CommonJS/ESM errors (`TS1479`/`TS1541`) on `sidecarSupervisor.ts`, selftest field mismatch (`summary.errors` -> `evidence.modErrorCount`), `ACTION_RECEIPT_POLICY_BUNDLE_DURABLE_OWNER_DRIFT` (`503`) caused by adding `touchInstanceHeartbeat` to `config/durable-writers.json` without updating `config/action-receipt-coverage.json`, and CI `Quality` run `46753347128` Step 42 (`public identity agrees with the staged host discovery` rejecting `aliveAt` inside HTTP `publicForgeIdentity()`).
- **Sustain:** Keeping raw `fs` writes centralized in `instanceDiscovery.ts` via `writeRestricted` (`atomicWriteFile`), and running `stage-app` + `probe-app` locally before pushing the follow-up fix (`33/33 PASS`).
- **Improve work/approach:** Keep HTTP public identity schema (`publicForgeIdentity()`) strictly coupled to its downstream staged-probe contract while adding heartbeat timestamps to disk discovery records and `mcpBootstrap` results; always run `probe-app` locally after touching `server.ts` identity or supervisor lifecycle hooks.
- **Improve tools:** Preload dynamic ESM helpers with structural types when CommonJS esbuild bundles import ESM `src/lib/*` modules.
- **Highest-risk evidenced weakness:** Staged packaged sidecar probe (`probe-staged-app.mjs`) was not run locally before pushing `c1a5e5d`; running `npm run stage-app --prefix vscode-extension && npm run probe-app --prefix vscode-extension` locally when modifying startup/identity closes that gap (`0` remaining risk delta).
- **Lessons banked:** Repository plan record stored in `docs/plans/2026-12-01-headless-forge-heartbeat-and-clean-discovery.md`.
