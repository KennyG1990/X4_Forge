# Unit 97 — Unbound Account-Level Agent Keys, Agent Workspace Provisioning, Nested-Mod Guard & Actionable `deploy-verify` Preflight Guidance (`#146`, `#147`)

Task: Resolve the multi-mod agent Catch-22 (`#146`, `#147`) end-to-end by (1) introducing explicit unbound account-level agent keys (`workspaceBinding: 'unbound'`), (2) enabling unbound `deploy`/`all` agent keys to provision top-level sibling mod workspaces inside `modWorkspacePath` via `POST /api/agent/workspaces` with driver lease + idempotent `actionReceiptStore` replay/conflict enforcement, (3) blocking nested sub-extension `*/content.xml` manifests (`409 NESTED_MOD_FOLDER_FORBIDDEN`), and (4) enriching `409 DEPLOY_WORKSPACE_MOD_MISMATCH` with structured `nextActor`/`action` guidance across key store, HTTP API, Studio UI, and VS Code extension.
Lane: FULL | Status: VERIFIED

## PLAN
- **Bounded unit:**
  1. **Shared key creation confirmation (`shared/agentKeyCreationContract.ts`):**
     - Export `AgentKeyWorkspaceBinding = 'bound' | 'unbound'` and optional `workspaceBinding` on `RequestedAgentKeyAuthority`.
     - Verify `workspaceBinding` in `createdAgentKeyMatchesRequestedAuthority` (`unbound` requires `record.workspaceBinding === 'unbound' && record.workspaceId === undefined`; `bound`/omitted rejects unrequested `unbound` substitutes; unknown binding values are rejected).
  2. **Durable key store (`src/lib/agentKeys.ts`):**
     - Add `workspaceBinding?: AgentKeyWorkspaceBinding` on `AgentKeyRecord`, `AgentKeyVerify`, and `AgentKeyStore.create`.
     - Enforce `bindingValid` in `isAgentKeyRecord` (`unbound` forbids `workspaceId`; `bound`/omitted validates `workspaceId` format if present). Persist `workspaceBinding: 'unbound'` only on unbound records so bound/legacy `v3` records keep format compatibility.
  3. **Server auth, workspace registry provisioning, nested-mod guard & `#147` preflight (`server.ts`, `config/forge-route-dispositions.json`, `config/action-receipt-coverage.json`, `src/lib/actionReceiptPolicyBundle.ts`, `config/durable-writers.json`, `src/lib/forgeCapabilities.ts`, `src/server/projectApiContract.ts`):**
     - Carry `workspaceBinding` on `RequestActor`.
     - In `resolveWorkspaceAuthority`, `GET /api/agent/workspaces`, and `POST /api/agent/workspaces/bootstrap`, allow `actor.workspaceBinding === 'unbound'` to address any valid workspace via `x-workspace-id` (and list all workspaces), while keeping legacy unbound (`!actor.workspaceId && actor.workspaceBinding !== 'unbound'`) returning `403 WORKSPACE_BINDING_REQUIRED` and bound keys enforcing `403 WORKSPACE_BINDING_MISMATCH`.
     - Accept `workspaceBinding` on `POST /api/agent/keys` (rejecting `unbound + body.workspaceId` with `400 AGENT_KEY_WORKSPACE_BINDING_CONFLICT`, ignoring ambient Studio `x-workspace-id` header, passing `undefined` as 6th arg `configurationRequest` and `workspaceBinding` as 7th arg) and document `workspaceBindings` on `GET /api/agent/keys`.
     - Update `POST /api/agent/workspaces` (`config/forge-route-dispositions.json` `disposition: "legacy-agent-api"`, `agentScopes: ["deploy"]`, `resourceClass: "configured-root"`, `workspaceMode: "none"`; `src/server/projectApiContract.ts` `validateWorkspaceCreateBody` allowing `path`, `modId`, `reason`; reviewed capability + promoted action-receipt manifest) so unbound `deploy`/`all` keys can provision a top-level sibling mod folder inside `modWorkspacePath`, enforcing driver lease, directory safety, `409 NESTED_MOD_FOLDER_FORBIDDEN`, `400 NOT_A_MOD_FOLDER`, `409 WORKSPACE_MOD_ID_MISMATCH`, idempotent replay check via `actionReceiptStore.tryRead`, `409 WORKSPACE_MOD_ALREADY_REGISTERED` (with `existingWorkspaceId`), and atomic receipt commit via `executeWorkspaceCreateReceipt`.
     - Keep `resolveModFolder`, `POST /api/agent/mod-folder/import`, and `deployVerifyHandler` rejecting nested sub-extension `*/content.xml` manifests with `409 NESTED_MOD_FOLDER_FORBIDDEN`.
     - Guard `requestDeployOperation(req)` so non-dry-run agent `deploy-verify` without `x-workspace-id` returns `400 WORKSPACE_ID_REQUIRED` (or `403 WORKSPACE_BINDING_REQUIRED` for legacy keys) before `sourceOperationKeys` runs.
     - Enrich `409 DEPLOY_WORKSPACE_MOD_MISMATCH` with `addressedWorkspaceId`, `addressedModId`, `requestedModId`, `keyWorkspaceBinding`, unbound-only `matchingWorkspaceId`, `nextActor` (`'agent' | 'studio'`), and actionable `action` (recommending `POST /api/agent/workspaces` when an unbound `deploy`/`all` key addresses the wrong workspace for an unregistered mod).
  4. **Studio UI & VS Code Extension (`src/components/AgentBridge.tsx`, `vscode-extension/src/extension.ts`):**
     - Default Studio Agent Bridge creation (`newKeyWorkspaceBinding`) to `'unbound'` (`binding: all workspaces (recommended)`), add `data-testid="agent-key-workspace-binding"`, update copy/reveal snippet, add `'all'` scope badge styling, and render `'all workspaces (unbound)'` row pill.
     - Add `'all'` scope and `"All workspaces (recommended)"` (`unbound` first) QuickPick in `x4forge.createAgentKey`, fixing `'all'` option filtering.
  5. **End-to-end HTTP route tests (`scripts/route-integration.mjs`):**
     - Cover unbound key minting, `unbound + body.workspaceId` rejection, bound `deployKey` rejection on `POST /api/agent/workspaces` (`403 UNBOUND_AGENT_KEY_REQUIRED`), `writeKey` scope rejection (`403 AGENT_SCOPE_DENIED`), multi-workspace listing & effective discovery, agent provisioning of sibling mod C + idempotent replay + `409 WORKSPACE_MOD_ALREADY_REGISTERED`, nested mod-inside-mod `409 NESTED_MOD_FOLDER_FORBIDDEN`, missing header `400 WORKSPACE_ID_REQUIRED`, `x-workspace-id` mismatch `409 DEPLOY_WORKSPACE_MOD_MISMATCH` (`nextActor: 'agent'`, `matchingWorkspaceId` when registered vs provisioning `action` when unregistered vs bound `nextActor: 'studio'` without `matchingWorkspaceId` leak), and immediate cross-workspace `401` on revoke.
- **Assumptions & authoritative references:**
  - Owning issues: `https://github.com/KennyG1990/X4_Forge/issues/146` and `https://github.com/KennyG1990/X4_Forge/issues/147`.
  - Capability/receipt/writer contracts: `config/forge-route-dispositions.json`, `config/action-receipt-coverage.json`, `src/lib/actionReceiptPolicyBundle.ts`, `config/durable-writers.json`, `src/lib/forgeCapabilities.ts` (parity row `missingBehavior` updated; `no capability-map delta` in core count, `0` new raw `fs.*` writers).
- **Out of scope:** Cross-root workspace registration outside configured `modWorkspacePath`, creating empty folders without `content.xml` via `POST /api/agent/workspaces`, or altering existing legacy/bound key isolation.
- **Risks & rollback:**
  - Risk: confusing pre-migration legacy keys (`workspaceId === undefined`) with explicit unbound keys (`workspaceBinding === 'unbound'`), leaking unrelated workspace IDs on bound-key failures, or weak action-receipt replay guards on `POST /api/agent/workspaces`. Mitigated via explicit `workspaceBinding === 'unbound'` discriminator, gating `matchingWorkspaceId` strictly on `isUnbound`, and reusing `executeWorkspaceCreateReceipt` + promoted `action-receipt-coverage` manifest.
  - Rollback target: `abca0cd3a3a7432ed41d8d0ac6ae92532292e55d`.

## BASELINE
- **Revision:** `abca0cd3a3a7432ed41d8d0ac6ae92532292e55d` (`main == origin/main`), clean working tree prior to Unit 97.

## RECONCILE
- **Resources & callers/writers searched:** `shared/agentKeyCreationContract.ts`, `src/lib/agentKeys.ts`, `server.ts` (`resolveWorkspaceAuthority`, `GET /api/agent/keys`, `POST /api/agent/keys`, `GET /api/agent/workspaces`, `POST /api/agent/workspaces/bootstrap`, `POST /api/agent/workspaces`, `resolveModFolder`, `POST /api/agent/mod-folder/import`, `requestDeployOperation`, `deployVerifyHandler`), `src/components/AgentBridge.tsx`, `vscode-extension/src/extension.ts`, `config/forge-route-dispositions.json`, `config/action-receipt-coverage.json`, `src/lib/actionReceiptPolicyBundle.ts`, `config/durable-writers.json`, `src/lib/forgeCapabilities.ts`, `src/server/projectApiContract.ts`, `scripts/route-integration.mjs`.
- **Capability-map delta:** Updated `src/lib/forgeCapabilities.ts` workspace-creation parity `missingBehavior` (`0` new capabilities, `0` new raw `fs.*` writers; promoted reviewed candidate in `config/action-receipt-coverage.json` and pinned hash in `src/lib/actionReceiptPolicyBundle.ts`).
- **3-strike / hazard-sweep check:** Key creation, workspace authority, and action-receipt boundaries audited cleanly; every state mutation remains metered by `agentKeyStore` hashes/revocation, `driverLeaseStore`, `validateProtectedWriteTargets`, `actionReceiptStore`, and `validateWorkspaceCreateBody`.

## IMPLEMENT
- **Actual bounded changes (`12` tracked source/config/test files + plan record):**
  - `shared/agentKeyCreationContract.ts` (`+57`): added `AgentKeyWorkspaceBinding`, `RequestedAgentKeyAuthority.workspaceBinding`, matching assertions, and selftests (`15/15`).
  - `src/lib/agentKeys.ts` (`+47/-3`): added optional `workspaceBinding`, validation in `isAgentKeyRecord`, 7th parameter in `AgentKeyStore.create`, and selftests.
  - `server.ts` (`+346/-37`): added `RequestActor.workspaceBinding`, unbound `x-workspace-id` routing across workspaces, `POST /api/agent/keys` binding validation + fix passing `undefined` as 6th `configurationRequest` arg, `POST /api/agent/workspaces` unbound `deploy`/`all` provisioning inside `modWorkspacePath`, `requestDeployOperation` missing-workspace guard, `409 NESTED_MOD_FOLDER_FORBIDDEN` across `resolveModFolder` / `mod-folder/import` / `POST /api/agent/workspaces` / `deployVerifyHandler`, and structured `409 DEPLOY_WORKSPACE_MOD_MISMATCH` (`#147`) payload.
  - `src/components/AgentBridge.tsx` (`+30/-4`): defaulted key creation binding to `'unbound'`, added binding selector (`data-testid="agent-key-workspace-binding"`), copy/reveal guidance, `'all'` scope pill, and `'all workspaces (unbound)'` table badge.
  - `vscode-extension/src/extension.ts` (`+29/-4`): added `'all'` scope and `"All workspaces (recommended)"` (`unbound` first) QuickPick in `x4forge.createAgentKey`, fixing `'all'` capability filter.
  - `config/forge-route-dispositions.json`, `config/action-receipt-coverage.json`, `src/lib/actionReceiptPolicyBundle.ts`, `config/durable-writers.json`, `src/lib/forgeCapabilities.ts`, `src/server/projectApiContract.ts`: aligned route disposition, promoted reviewed action-receipt manifest (`4e65194168a52aeda505ed996dc990dab997c2ad7e40c10120ee0e9bf2dba21a`), updated `sourceFingerprint` (`1324710c0c3f6cc98851149955f13e7603d0a3db3b0ce2dc07b204678321c4f3`, `0` writer count additions), updated parity row `missingBehavior`, and allowed `path`/`modId`/`reason` in `validateWorkspaceCreateBody`.
  - `scripts/route-integration.mjs` (`+178/-10`): added full `#146` Slice 1+2 + `#147` + `NESTED_MOD_FOLDER_FORBIDDEN` end-to-end checks and updated `deploy_key_cannot_administer_workspace_registry` + `write_key_cannot_provision_workspace_via_agent_route`.

## VALIDATE (Strictly Post-Final-Edit)
- `npm run test:routes`: exit `0` (**`835/835 PASS`**).
- `npm run precommit:check`: exit `0` (`[precommit] OK`).
- `npm run lint -- --max-warnings 600`: exit `0` (`0` errors, `567` pre-existing warnings).
- `npm run typecheck`: exit `0`.
- `npm run test:writers`: exit `0` (`31/31` selftest + `PASS` manifest audit + `8/8` `durableWrite`).
- `npm run test:capabilities`: exit `0` (`119` capabilities, `408` disposed routes, `120` MCP aliases, `53` UI-action parity rows).
- `npm run test:extension-capabilities`: exit `0` (`8/8` PASS).
- `npm run test:action-receipt-coverage:selftest`: exit `0` (`79/79` + `23/23` PASS).
- `runAgentKeyCreationContractSelftest()` & `runAgentKeysSelftest()`: **`15/15`** (`allPassed: true`) & `pass: true`.
- `npm run build` / `npm run build --prefix vscode-extension`, `npm run test:oracles`, isolated dev IDE reload/probe, live sidecar restart & key unbind, and GitHub Actions `Quality` run post-commit.

## REVIEW
- `#146` Slice 1 (unbound account-level keys + Studio UI + VS Code extension): **Done and evidenced**.
- `#146` Slice 2 (`POST /api/agent/workspaces` agent provisioning inside `modWorkspacePath` with driver lease + idempotent receipts + duplicate mod rejection): **Done and evidenced**.
- `#147` (`DEPLOY_WORKSPACE_MOD_MISMATCH` structured `nextActor`/`action`/`matchingWorkspaceId` guidance without leaking across bound keys): **Done and evidenced**.
- Nested mod-inside-mod prevention (`409 NESTED_MOD_FOLDER_FORBIDDEN` across `resolveModFolder`, `mod-folder/import`, `POST /api/agent/workspaces`, `deployVerifyHandler`): **Done and evidenced**.
- Legacy unbound keys (`403 WORKSPACE_BINDING_REQUIRED`) & bound keys (`403 WORKSPACE_BINDING_MISMATCH`, `403 UNBOUND_AGENT_KEY_REQUIRED`) isolation preserved: **Done and evidenced**.

## CLOSE
- **Status:** `VERIFIED` (`835/835` routes, `[precommit] OK`, static/writer/capability/receipt contracts green; `#146` and `#147` stay open pending packaged release delivery and external consumer verification).
- **Suggested commit title:** `feat(agent): add unbound keys, agent workspace provisioning, nested-mod guard, and preflight guidance (#146, #147)`

## AAR
- **Triggers:** Non-clean —
  1. `server.ts` initially passed `workspaceBinding` as the 6th positional argument to `agentKeyStore.create` (which expects `configurationRequest?: unknown` in position 6 and `workspaceBinding` in position 7), caught by `minted_read_write_and_deploy_keys` in the initial `test:routes` run.
  2. `coordinatedSourceOperation` invokes `requestDeployOperation(req)` -> `requestWorkspace(req)` before `deployVerifyHandler`, turning missing `x-workspace-id` on unbound non-dry-run deploys into `500 SOURCE_COORDINATION_FAILED`; fixed in `requestDeployOperation` to throw `400 WORKSPACE_ID_REQUIRED` (and `403 WORKSPACE_BINDING_REQUIRED` for legacy keys).
  3. Initial `test:routes` assertions checked nested `.actor` and omitted `x-workspace-id` on `GET /api/agent/capabilities/effective` (`workspaceMode: "required"`), and pre-existing `deploy_key_cannot_administer_workspace_registry` expected `STUDIO_SESSION_REQUIRED` instead of `UNBOUND_AGENT_KEY_REQUIRED`; updated assertions and verified `writeKey` still hits `AGENT_SCOPE_DENIED`.
  4. `action-receipt-coverage` and `durable-writer-audit` required candidate promotion (`4e651941...`) and `server.ts` `sourceFingerprint` refresh (`0` new writers) after folding `#146` Slice 2 into `POST /api/agent/workspaces`.
- **Sustain:** Keeping explicit `workspaceBinding: 'unbound'` separate from legacy `workspaceId === undefined` keys, gating `matchingWorkspaceId` on `isUnbound`, and folding `POST /api/agent/workspaces` provisioning + `NESTED_MOD_FOLDER_FORBIDDEN` into one cohesive contract caught both sides of the multi-mod Catch-22 cleanly.
- **Improve work/approach:** Check positional signatures of optional parameters on existing store helpers before wiring new arguments in route handlers.
- **Improve tools:** `No evidenced risk delta` (`runAgentKeyCreationContractSelftest()` returns `{ allPassed, passed, total, checks }` rather than a raw array).
