/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DestructiveRecoveryStore, RECOVERY_MAX_WORKSPACE_BYTES, RECOVERY_MAX_WORKSPACE_STATE_BYTES } from './destructiveRecovery';
import { WORKSPACE_REGISTRY_MAX_BYTES } from './workspaceRegistry';
import { sanitizeWorkspace, type ModWorkspace } from '../types';
import {
  classifyDiskFileCounts,
  classifyLocalEditState,
  decideDiskSyncAction,
  isContentVersionDrifted,
  DEPLOY_SNAPSHOT_RETENTION,
  isLargeScriptSource,
  isStampBehindDisk,
  LARGE_SOURCE_SCRIPT_BYTES,
  manualReloadRetryHeads,
  mayRefreshFromDiskWithoutAsking,
  scriptSourceBytes,
  shouldArchiveReplacedCopy,
  workspaceImportSubstanceHash,
  type WorkspaceSourceSyncStatus,
} from './workspaceSourceSync';
import { selectWorkspaceValidationFiles } from './workspaceValidationInputs';
import { classifyPath, type ProjectFile } from './extensionProject';
import { buildReadinessStages, type BuildReadinessInput } from './readiness';

function makeBaseWorkspace(): ModWorkspace {
  const raw = sanitizeWorkspace({
    id: 'ws_sync_test',
    name: 'Test Mod',
    version: '201',
    author: 'Tester',
    description: 'Sync test workspace',
    nodes: [],
    links: [],
    uiWidgets: [],
    uiTheme: {
      backgroundColor: '#0F1115',
      borderColor: '#06b6d4',
      accentColor: '#0891b2',
      opacity: 0.95,
      showIcons: true,
    },
    sourceStamp: {
      dir: 'C:\\Temp\\TestMod',
      hash: 'disk_hash_1',
      at: '2026-11-28T00:00:00.000Z',
    },
  });
  const importedWorkspaceHash = workspaceImportSubstanceHash(raw);
  return {
    ...raw,
    sourceStamp: {
      dir: raw.sourceStamp!.dir,
      hash: raw.sourceStamp!.hash,
      at: raw.sourceStamp!.at,
      importedWorkspaceHash,
    },
  };
}

function makeDriftStatus(over: Partial<WorkspaceSourceSyncStatus> = {}): WorkspaceSourceSyncStatus {
  return {
    known: true,
    inSync: false,
    detail: 'Folder changed on disk.',
    stampedHash: 'disk_hash_1',
    currentHash: 'disk_hash_2',
    diskMeta: { id: 'test_mod', name: 'Test Mod', version: '330' },
    diskFileCounts: { total: 6, md: 1, aiscripts: 4, libraries: 0, t: 1, ui: 0 },
    localEditState: 'clean',
    canAutoSync: true,
    versionDrifted: true,
    reimportTarget: { root: 'workspace', path: 'test_mod' },
    ...over,
  };
}

export function runWorkspaceSourceSyncSelftest(): { passed: number; total: number } {
  const checks: Array<[string, () => void]> = [
    [
      'manual_reload_adopts_the_conflict_heads_once_and_auto_never_retries',
      () => {
        const conflict = { error: 'head_conflict', currentHead: 'srvhead', currentSnapshotHash: 'srvsnap' };
        assert.deepEqual(manualReloadRetryHeads('manual', 409, conflict), { expectedHead: 'srvhead', expectedSnapshotHash: 'srvsnap' });
        assert.deepEqual(manualReloadRetryHeads('manual', 409, { ...conflict, error: 'snapshot_conflict' }),
          { expectedHead: 'srvhead', expectedSnapshotHash: 'srvsnap' });
        assert.equal(manualReloadRetryHeads('auto', 409, conflict), null, 'auto refresh never overrides a moved head');
        assert.equal(manualReloadRetryHeads('manual', 500, conflict), null);
        assert.equal(manualReloadRetryHeads('manual', 409, { error: 'version_conflict', currentHead: 'a', currentSnapshotHash: 'b' }), null);
        assert.equal(manualReloadRetryHeads('manual', 409, { error: 'head_conflict', currentHead: 'a' }), null, 'needs both heads');
        assert.equal(manualReloadRetryHeads('manual', 409, null), null);
      },
    ],
    [
      'clean_imported_workspace_allows_auto_reload',
      () => {
        const ws = makeBaseWorkspace();
        assert.equal(classifyLocalEditState(ws), 'clean');
        // Refreshing stamp hash/at alone keeps substance clean.
        const stampedOnly: ModWorkspace = {
          ...ws,
          sourceStamp: { ...ws.sourceStamp!, hash: 'disk_hash_1b', at: '2026-11-28T01:00:00.000Z' },
        };
        assert.equal(classifyLocalEditState(stampedOnly), 'clean');
        const decision = decideDiskSyncAction({
          sourceSync: makeDriftStatus(),
          workspace: ws,
          hasUnsavedLocalDirty: false,
          queuedSyncs: 0,
          syncConflict: false,
          inFlightReload: false,
          dismissedDiskHash: null,
          lastFailedAutoReloadHash: null,
        });
        assert.equal(decision, 'auto-reload');
      },
    ],
    [
      'local_edits_refuse_auto_reload_and_prompt_banner',
      () => {
        const ws = makeBaseWorkspace();
        const edited: ModWorkspace = { ...ws, version: '331' };
        assert.equal(classifyLocalEditState(edited), 'local-edits');
        const decision = decideDiskSyncAction({
          sourceSync: makeDriftStatus(),
          workspace: edited,
          hasUnsavedLocalDirty: false,
          queuedSyncs: 0,
          syncConflict: false,
          inFlightReload: false,
          dismissedDiskHash: null,
          lastFailedAutoReloadHash: null,
        });
        assert.equal(decision, 'prompt-banner');
      },
    ],
    [
      // DA-2 (#140, owner decision): the reported case. A copy imported at content.xml 201
      // before import fingerprints existed, with disk now at 360, refreshes without a banner.
      'owner_case_legacy_201_copy_with_disk_360_refreshes_without_asking',
      () => {
        const ws = makeBaseWorkspace();
        const legacy: ModWorkspace = {
          ...ws,
          version: '201',
          sourceStamp: { dir: ws.sourceStamp!.dir, hash: 'fad0d9eea1f9dc9f:125', at: '2026-10-22T04:12:54.220Z' },
        };
        assert.equal(classifyLocalEditState(legacy), 'legacy-stamp');
        assert.equal(mayRefreshFromDiskWithoutAsking('legacy-stamp'), true);
        const status = makeDriftStatus({
          stampedHash: 'fad0d9eea1f9dc9f:125',
          currentHash: '38dedf0633f15558:800',
          diskMeta: { id: 'test_mod', name: 'Test Mod', version: '360' },
          localEditState: 'legacy-stamp',
          canAutoSync: true,
        });
        const args = {
          sourceSync: status,
          workspace: legacy,
          hasUnsavedLocalDirty: false,
          queuedSyncs: 0,
          syncConflict: false,
          inFlightReload: false,
          dismissedDiskHash: null,
          lastFailedAutoReloadHash: null,
        };
        assert.equal(decideDiskSyncAction(args), 'auto-reload');
        // Unsaved canvas edits still ask, even on a legacy copy.
        assert.equal(decideDiskSyncAction({ ...args, hasUnsavedLocalDirty: true }), 'prompt-banner');
        // The replaced copy is archived because the same folder is re-stamped from newer disk.
        const refreshed: ModWorkspace = {
          ...legacy,
          version: '360',
          sourceStamp: { dir: ws.sourceStamp!.dir.toUpperCase(), hash: '38dedf0633f15558:800', at: '2026-11-30T03:10:56.018Z' },
        };
        assert.equal(shouldArchiveReplacedCopy(legacy, refreshed), true);
        assert.equal(shouldArchiveReplacedCopy(refreshed, refreshed), false);
        assert.equal(shouldArchiveReplacedCopy(legacy, { sourceStamp: { dir: 'D:\\Other', hash: 'x', at: '' } }), false);
        assert.equal(shouldArchiveReplacedCopy(null, refreshed), false);
      },
    ],
    [
      // DA-2 scale: the owner's mod refreshes on every deploy at about 90 MB. Only the first
      // (legacy) copy is archived; later clean copies are disk imports and are not.
      'owner_case_repeated_refreshes_archive_only_the_legacy_copy',
      () => {
        const ws = makeBaseWorkspace();
        const legacy: ModWorkspace = {
          ...ws,
          version: '201',
          sourceStamp: { dir: ws.sourceStamp!.dir, hash: 'fad0d9eea1f9dc9f:125', at: '2026-10-22T04:12:54.220Z' },
        };
        const importAt = (version: string, hash: string): ModWorkspace => {
          const imported: ModWorkspace = { ...ws, version, sourceStamp: { dir: ws.sourceStamp!.dir, hash, at: '2026-11-30T00:00:00.000Z' } };
          return { ...imported, sourceStamp: { ...imported.sourceStamp!, importedWorkspaceHash: workspaceImportSubstanceHash(imported) } };
        };
        let current = legacy;
        let archives = 0;
        const fingerprints = ['38dedf0633f15558:800', '48dedf0633f15558:801', '58dedf0633f15558:802', '68dedf0633f15558:803', '78dedf0633f15558:804'];
        fingerprints.forEach((hash, i) => {
          const next = importAt(String(360 + i), hash);
          // Every refresh of a clean or legacy copy is allowed without asking.
          assert.equal(mayRefreshFromDiskWithoutAsking(classifyLocalEditState(current)), true);
          if (shouldArchiveReplacedCopy(current, next)) archives += 1;
          current = next;
        });
        assert.equal(archives, 1, 'five refreshes archive only the original legacy copy');
        const edited: ModWorkspace = { ...current, description: 'edited in the Studio' };
        assert.equal(classifyLocalEditState(edited), 'local-edits');
        assert.equal(shouldArchiveReplacedCopy(edited, importAt('370', '88dedf0633f15558:805')), true, 'edited copies are archived');
      },
    ],
    [
      // Owner decision: large mods load by button; small mods keep refreshing on their own.
      'large_sources_load_by_button_and_small_sources_auto_refresh',
      () => {
        const aiLiveLike = [
          { path: 'md/ai_influence_chat.xml', size: 2_400_000 },
          { path: 'md/aic_business.xml', size: 600_000 },
          { path: 'aiscripts/order.aic.x.xml', size: 77_000 },
          { path: 'ui/addons/big.lua', size: 9_000_000 },
        ];
        assert.equal(scriptSourceBytes(aiLiveLike), 3_077_000, 'only MD and AI script XML count');
        assert.equal(isLargeScriptSource(scriptSourceBytes(aiLiveLike)), true);
        assert.equal(isLargeScriptSource(scriptSourceBytes([{ path: 'md/small.xml', size: 40_000 }])), false);
        assert.equal(isLargeScriptSource(LARGE_SOURCE_SCRIPT_BYTES), false);
        assert.equal(isLargeScriptSource(LARGE_SOURCE_SCRIPT_BYTES + 1), true);
        const ws = makeBaseWorkspace();
        const args = {
          workspace: ws, hasUnsavedLocalDirty: false, queuedSyncs: 0, syncConflict: false,
          inFlightReload: false, dismissedDiskHash: null, lastFailedAutoReloadHash: null,
        };
        // The server withholds canAutoSync for a large source: the Studio offers the button.
        assert.equal(decideDiskSyncAction({ ...args, sourceSync: makeDriftStatus({ canAutoSync: false, largeSource: true }) }), 'prompt-banner');
        assert.equal(decideDiskSyncAction({ ...args, sourceSync: makeDriftStatus({ largeSource: false }) }), 'auto-reload');
        assert.equal(DEPLOY_SNAPSHOT_RETENTION, 5, 'deploy snapshots keep the newest 5');
      },
    ],
    [
      'owner_case_workspace_limits_hold_a_90_mb_mod',
      () => {
        const aiLiveSanitizedBytes = 90_296_394; // measured fresh import of the owner's mod
        assert.ok(WORKSPACE_REGISTRY_MAX_BYTES >= aiLiveSanitizedBytes * 2, 'registry accepts the mod with headroom');
        assert.ok(RECOVERY_MAX_WORKSPACE_STATE_BYTES >= WORKSPACE_REGISTRY_MAX_BYTES, 'every accepted workspace can be replaced reversibly');
        assert.equal(RECOVERY_MAX_WORKSPACE_BYTES, 32 * 1024 * 1024, 'file and directory recovery budget is unchanged');
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-da2-recovery-'));
        try {
          const store = new DestructiveRecoveryStore({ root });
          const big = { name: 'large', blob: 'x'.repeat(RECOVERY_MAX_WORKSPACE_BYTES + 1024) };
          const record = store.createWorkspace({
            workspaceId: 'ws_0123456789abcdef01234567',
            beforeWorkspace: big,
            beforeHash: 'aaaaaaaaaaaaaaaa',
            beforeSnapshotHash: 'bbbbbbbbbbbbbbbb',
            expectedCurrentHash: 'cccccccccccccccc',
            expectedCurrentSnapshotHash: 'dddddddddddddddd',
            summary: 'above the old 32 MiB cap',
          });
          assert.equal(record.status, 'ready');
          const read = store.read(record.id);
          assert.ok(read.ok && (read.record as { beforeWorkspace?: { blob?: string } }).beforeWorkspace?.blob?.length === big.blob.length);
          const smallStore = new DestructiveRecoveryStore({ root: path.join(root, 'small'), maxWorkspaceBytes: 256 });
          assert.throws(() => smallStore.createWorkspace({
            workspaceId: 'ws_0123456789abcdef01234567', beforeWorkspace: { blob: 'y'.repeat(512) },
            beforeHash: 'a', beforeSnapshotHash: 'b', expectedCurrentHash: 'c', expectedCurrentSnapshotHash: 'd', summary: 'capped',
          }), /exceeds 256 bytes/);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      },
    ],
    [
      'owner_case_validation_never_mixes_a_stale_copy_with_disk_files',
      () => {
        assert.equal(isStampBehindDisk('fad0d9eea1f9dc9f:125', '38dedf0633f15558:800'), true);
        assert.equal(isStampBehindDisk('38dedf0633f15558:800', '38dedf0633f15558:800'), false);
        assert.equal(isStampBehindDisk(undefined, '38dedf0633f15558:800'), false);
        const staleCopy = {
          'content.xml': '<content version="201"/>',
          'md/ai_influence_chat.xml': '<mdscript name="old"/>',
          'md/only_in_copy.xml': '<mdscript name="removed_on_disk"/>',
        };
        const disk: ProjectFile[] = [
          ['content.xml', '<content version="360"/>'],
          ['md/ai_influence_chat.xml', '<mdscript name="current"/>'],
          ['md/aic_business.xml', '<mdscript name="new"/>'],
        ].map(([path, content]) => ({ path, kind: classifyPath(path), content }));
        const mixed = selectWorkspaceValidationFiles(staleCopy, disk, new Set());
        assert.equal(mixed.byPath.get('md/ai_influence_chat.xml')?.content, '<mdscript name="old"/>', 'legacy rule prefers the canvas copy');
        const diskOnly = selectWorkspaceValidationFiles(staleCopy, disk, new Set(), { diskAuthoritative: true });
        assert.deepEqual([...diskOnly.byPath.keys()].sort(), ['content.xml', 'md/ai_influence_chat.xml', 'md/aic_business.xml']);
        assert.equal(diskOnly.byPath.get('md/ai_influence_chat.xml')?.content, '<mdscript name="current"/>');
        assert.equal(diskOnly.byPath.get('content.xml')?.content, '<content version="360"/>');
        assert.equal(diskOnly.origins?.workspaceFiles, 0);
        assert.equal(diskOnly.origins?.diskFiles, 3);
        // An explicit unsaved editor buffer for a named path still wins for that path.
        const withOverride = selectWorkspaceValidationFiles(
          { ...staleCopy, 'md/aic_business.xml': '<mdscript name="editor"/>' }, disk,
          new Set(['md/aic_business.xml']), { diskAuthoritative: true });
        assert.equal(withOverride.byPath.get('md/aic_business.xml')?.content, '<mdscript name="editor"/>');
        assert.equal(withOverride.byPath.get('md/ai_influence_chat.xml')?.content, '<mdscript name="current"/>');
        assert.equal(withOverride.origins?.overrideFiles, 1);
        assert.deepEqual(withOverride.origins?.differentDiskPaths, ['md/aic_business.xml'], 'an editor buffer that differs from disk is reported');
      },
    ],
    [
      'owner_case_deploy_matching_disk_is_not_stale',
      () => {
        const input: BuildReadinessInput = {
          workspaceName: 'x4 AiLive',
          workspaceHash: 'e45e396a80fa0988',
          graphDiagnostics: [],
          packageDiagnostics: [],
          diagnosticSource: 'project',
          diskSourceHash: '38dedf0633f15558:800',
          watcher: {
            phase: 'ready',
            sinceDeploy: { hasDeploy: true, changedSinceDeploy: false, summary: 'deployed' },
            verdict: { state: 'loaded_clean', detail: 'loaded', errorCount: 0 },
            lastDeploy: {
              workspaceName: 'x4 AiLive',
              workspaceHash: '3c0722319392aaca',
              deployedAt: '2026-11-30T03:13:34.604Z',
              deployedPath: 'X:/extensions/x4_ai_influence',
              validationOutcome: 'incomplete-checks',
              sourceFingerprint: '38dedf0633f15558:800',
            },
          },
        };
        const stages = buildReadinessStages(input);
        const deployed = stages.find(stage => stage.id === 'deployed')!;
        assert.notEqual(deployed.status, 'stale');
        assert.equal(deployed.status, 'warning');
        assert.equal(stages.find(stage => stage.id === 'seen')!.status, 'pass');
        const afterDiskEdit = buildReadinessStages({ ...input, diskSourceHash: '1111111111111111:801' });
        assert.equal(afterDiskEdit.find(stage => stage.id === 'deployed')!.status, 'stale');
      },
    ],
    [
      'dirty_queued_conflict_and_failed_hash_guards_block_auto_reload',
      () => {
        const ws = makeBaseWorkspace();
        const baseArgs = {
          sourceSync: makeDriftStatus(),
          workspace: ws,
          hasUnsavedLocalDirty: false,
          queuedSyncs: 0,
          syncConflict: false,
          inFlightReload: false,
          dismissedDiskHash: null,
          lastFailedAutoReloadHash: null,
        };
        assert.equal(decideDiskSyncAction({ ...baseArgs, hasUnsavedLocalDirty: true }), 'prompt-banner');
        assert.equal(decideDiskSyncAction({ ...baseArgs, queuedSyncs: 1 }), 'prompt-banner');
        assert.equal(decideDiskSyncAction({ ...baseArgs, syncConflict: true }), 'prompt-banner');
        assert.equal(decideDiskSyncAction({ ...baseArgs, inFlightReload: true }), 'prompt-banner');
        assert.equal(decideDiskSyncAction({ ...baseArgs, lastFailedAutoReloadHash: 'disk_hash_2' }), 'prompt-banner');
        assert.equal(
          decideDiskSyncAction({ ...baseArgs, sourceSync: makeDriftStatus({ reimportTarget: null, canAutoSync: false }) }),
          'prompt-banner',
        );
        assert.equal(
          decideDiskSyncAction({ ...baseArgs, hasUnsavedLocalDirty: true, dismissedDiskHash: 'disk_hash_2' }),
          'none',
        );
        assert.equal(
          decideDiskSyncAction({ ...baseArgs, sourceSync: makeDriftStatus({ currentHash: undefined, canAutoSync: false }) }),
          'prompt-banner',
        );
        assert.equal(
          decideDiskSyncAction({ ...baseArgs, sourceSync: makeDriftStatus({ inSync: true }) }),
          'none',
        );
        assert.equal(
          decideDiskSyncAction({
            ...baseArgs,
            workspace: { ...ws, sourceStamp: { ...ws.sourceStamp!, hash: 'disk_hash_2' } },
            sourceSync: makeDriftStatus({
              stampedHash: 'disk_hash_1',
              currentHash: 'disk_hash_2',
              localEditState: 'local-edits',
              canAutoSync: false,
            }),
          }),
          'none',
        );
      },
    ],
    [
      'content_version_drift_uses_x4_numeric_normalization',
      () => {
        assert.equal(isContentVersionDrifted('330', '201'), true);
        assert.equal(isContentVersionDrifted('330', '3.3.0'), false);
        assert.equal(isContentVersionDrifted('330', '330'), false);
        assert.equal(isContentVersionDrifted('', '201'), false);
      },
    ],
    [
      'disk_file_counts_classify_x4_folders_case_insensitively',
      () => {
        const counts = classifyDiskFileCounts([
          'content.xml',
          'md/init.xml',
          'aiscripts\\order.aic.opord.protectposition.xml',
          'AISCRIPTS/lib.respond.inspected.xml',
          'libraries/wares.xml',
          'libraries/baskets.xml',
          't/0001-l044.xml',
          'ui.xml',
          'ui/panel.lua',
          'README.md',
        ]);
        assert.deepEqual(counts, {
          total: 10,
          md: 1,
          aiscripts: 2,
          libraries: 2,
          t: 1,
          ui: 2,
        });
      },
    ],
  ];

  for (const [name, fn] of checks) {
    try {
      fn();
    } catch (err) {
      console.error(`FAIL ${name}:`, err);
      throw err;
    }
  }
  return { passed: checks.length, total: checks.length };
}

const isEntry = typeof process !== 'undefined' && Array.isArray(process.argv) && process.argv[1]?.includes('workspaceSourceSync.selftest');
if (isEntry) {
  const result = runWorkspaceSourceSyncSelftest();
  console.log(`workspaceSourceSync.selftest PASS: ${result.passed}/${result.total}`);
}
