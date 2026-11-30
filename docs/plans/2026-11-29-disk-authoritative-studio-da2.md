# DA-2 — Disk-authoritative Studio: auto-refresh legacy copies, disk-only validation, disk-compared deploy readiness, one-line Beginner (`#140` follow-up)

Task: close the half of `#140` that `dfbc4cd` left open. A folder-backed workspace imported before import fingerprints existed (`legacy-stamp`) never refreshed from disk. Studio validation mixed that copy's old MD with today's disk files and reported errors that existed in neither. Deploy / In game compared the last deploy with the old copy and showed `stale` forever.
Lane: FULL | Status: see the owning issue checkpoint

## Owner decisions (2026-11-29) — the spec
1. Disk is the truth for a mod imported from a folder. A replaced old copy is kept as a recoverable archive.
2. Studio validation shows the real result for the current files on disk. It never mixes old-copy files with disk files.
3. A copy that is behind disk and has no evidence of Studio edits refreshes on its own, with no banner. That includes `legacy-stamp` copies, which cannot prove edits. A copy with real unsaved Studio edits still asks, and the buttons say honestly what they do.
4. Beginner mode shows one status line (Validated / Deployed / Seen in game, from the real receipt) plus one next action. Graph, warnings and pills appear only in Expert mode. Deploy and In game compare against disk, not the Studio copy.

## Reproduction (read-only, on the reporting workspace) — [REPRODUCED]
- The registered copy was imported on 2026-10-22 at content.xml 201 (125 files), with no `importedWorkspaceHash`. Disk is at 360 (800 files).
- `GET /api/agent/diagnostics` on that copy: 181 errors (116 `lua_md.missing_listener`, 65 `project.unresolved_cue_ref`). Each one names a cue or listener that exists in today's MD on disk and is absent from the October copy of the 15 modeled MD files. A path deploy (`deploy-verify` `{path}`) reports 0 errors.
- Readiness compared `lastDeploy.workspaceHash` (a fresh disk import) with the old copy's hash, so the result was always `stale`.

## Change
- `src/lib/workspaceSourceSync.ts`: `mayRefreshFromDiskWithoutAsking` (`clean` | `legacy-stamp`), `isStampBehindDisk`, `shouldArchiveReplacedCopy`. `decideDiskSyncAction` auto-reloads legacy copies; dirty canvas, queued syncs, conflicts and `local-edits` still prompt.
- `server.ts`:
  - status `canAutoSync` follows the same rule.
  - `runFullWorkspaceValidation` validates disk files only when the stamped copy is behind disk (`inputs.basis: 'disk'`; explicit editor overrides still win for their own paths), and skips the canvas-model doctor/patch checks for that stale copy.
  - A workspace replacement that re-stamps the same folder from newer disk first writes the replaced copy to `<data>/replaced-workspaces/<workspaceId>/replaced_<stamp>.json`. The write fails closed with `REPLACED_COPY_ARCHIVE_FAILED`, and archives are never deleted (no retention).
  - Successful deploys record `sourceFingerprint`.
- `src/server/runtimeDebuggerAdapter.ts`: persists and restores `sourceFingerprint` with the deploy baseline.
- `src/lib/readiness.ts`: Deploy compares `sourceFingerprint` with the current disk fingerprint when both exist (otherwise the old workspace-hash rule applies). A current deploy with qualifications still lets the game watcher certify loading. Experience confirmations bind to the disk identity.
- `src/lib/experienceMode.ts` + `src/components/BeginnerWorkspace.tsx` + `src/App.tsx`: Beginner is one status line plus one next action, centred in the workspace. The readiness pills, side panel and graph are Expert-only. The drift banner and its buttons were reworded.
- Tests: `src/lib/workspaceSourceSync.selftest.ts` (the reported case: legacy copy at 201, disk at 360; no mixing; a matching deploy is not stale), `npm run test:disk-authority` (+ Quality step); readiness and experience-mode selftests (oracles); e2e `disk-source-sync`, `experience-mode`, `deploy-review`.
- Manifests: `config/durable-writers.json` (one new atomic writer) and `config/action-receipt-coverage.json` + pinned SHA (owner text only).

## Out of scope
- Writing canvas edits through to disk (the canvas still holds unsaved edits until saved or deployed).
- Snapshot retention: this unit deletes nothing. Deploys already rotate the staging `.snapshots` at 30, and that is unchanged.

## Rollback
Revert this commit. The registry records written by auto-refresh are ordinary CAS commits with receipt recoveries, plus the archive file.

## Scale follow-up (DA-2 scale, 2026-11-30)
A real large mod (about 3.4 MB of MD, about 90 MB of sanitized workspace JSON) exposed four limits that the first unit did not meet:
- The registry refused the workspace (16 MiB cap) and receipt-owned replacement refused its recovery (32 MiB cap). `WORKSPACE_REGISTRY_MAX_BYTES` and the new `RECOVERY_MAX_WORKSPACE_STATE_BYTES` are now 256 MiB; the file and directory recovery budget stays 32 MiB.
- Every refresh archived a full copy. `shouldArchiveReplacedCopy` now archives only `legacy-stamp` or edited copies; a clean disk import holds nothing that disk does not.
- A 90 MB refresh blocked the sidecar for 1.5 to 2 minutes. Mods whose MD + AI script sources exceed `LARGE_SOURCE_SCRIPT_BYTES` (1 MiB) no longer refresh on their own: status reports `largeSource` and withholds `canAutoSync`, and the Studio offers a one-click "Load disk version". Small mods keep refreshing on their own.
- A large load must not stall a deploy. While a deploy holds or waits for the folder's source claim, status reports `deployActive`, the button is disabled, and large `mod-folder/import` and large workspace replacements refuse with `409 DEPLOY_IN_PROGRESS`.
- Deploy snapshots under `<staging>/.snapshots` keep the newest 5 (`DEPLOY_SNAPSHOT_RETENTION`, owner rule 2026-11-29), down from 30.

A separate correctness fix found by the full e2e run: when a stale copy validates on disk files, an unsaved editor buffer that differs from disk is still listed in `differentDiskPaths`.
