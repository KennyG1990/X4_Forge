/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Unit 75 (DA-1, #140) — Pure disk-authoritative workspace sync policy.
 *
 * Folder-backed workspaces freeze an imported JSON snapshot in the registry while
 * external editors, agents, git, or canonical deploys mutate files on disk.
 * Comparing live workspace substance against `sourceStamp.importedWorkspaceHash`
 * lets the Studio auto-sync folder-backed workspaces when disk changes.
 *
 * DA-2 (#140 follow-up, owner decisions 2026-11-29): disk is the truth for a mod
 * imported from a folder. A copy that is behind disk and carries no evidence of
 * Studio edits refreshes on its own, including copies that predate import-substance
 * hashing (`legacy-stamp`): they cannot prove edits, and the replaced copy is kept
 * as a recoverable archive. Only a copy with proven unsaved Studio edits
 * (`local-edits`, a dirty canvas, queued syncs or a sync conflict) still asks.
 */

import { sanitizeWorkspace, type ModWorkspace } from '../types';
import { toContentVersion } from './modCompiler';
import { canonicalWorkspaceContentPayload, fnvHash, stableStringify } from './workspaceIdentity';

export interface DiskContentMeta {
  id?: string;
  name?: string;
  version?: string;
  author?: string;
  description?: string;
}

export interface SourceReimportTarget {
  root: 'workspace' | 'filesystem';
  path: string;
}

export interface DiskFileCounts {
  total: number;
  md: number;
  aiscripts: number;
  libraries: number;
  t: number;
  ui: number;
}

export type LocalEditState = 'clean' | 'local-edits' | 'legacy-stamp';

/**
 * DA-2 scale (owner decision 2026-11-29): a mod whose MD + AI script sources exceed this many
 * bytes on disk is "large". Its graph model runs to tens of MB (a 3.4 MB MD tree is a 90 MB
 * workspace), and importing, replacing and validating it blocks the backend for minutes, so
 * it never refreshes automatically: the Studio offers a one-click "Load disk version" instead.
 */
export const LARGE_SOURCE_SCRIPT_BYTES = 1024 * 1024;

/** Deploy snapshots kept per mod (owner rule, 2026-11-29): the newest 5. */
export const DEPLOY_SNAPSHOT_RETENTION = 5;

export function isLargeScriptSource(scriptBytes: number | undefined | null): boolean {
  return typeof scriptBytes === 'number' && scriptBytes > LARGE_SOURCE_SCRIPT_BYTES;
}

/** Sum of MD and AI script bytes in a source-folder fingerprint (paths are mod-relative). */
export function scriptSourceBytes(entries: ReadonlyArray<{ path: string; size?: number }>): number {
  let total = 0;
  for (const entry of entries) {
    const norm = String(entry.path || '').replace(/\\/g, '/').toLowerCase();
    if ((norm.startsWith('md/') || norm.startsWith('aiscripts/')) && norm.endsWith('.xml')) total += Number(entry.size) || 0;
  }
  return total;
}

export interface WorkspaceSourceSyncStatus {
  known: boolean;
  inSync?: boolean;
  detail: string;
  stampedHash?: string;
  currentHash?: string;
  diskMeta?: DiskContentMeta | null;
  diskFileCounts?: DiskFileCounts;
  localEditState?: LocalEditState;
  canAutoSync?: boolean;
  versionDrifted?: boolean;
  reimportTarget?: SourceReimportTarget | null;
  /** MD + AI script bytes on disk; above LARGE_SOURCE_SCRIPT_BYTES the mod loads by button. */
  scriptBytes?: number;
  largeSource?: boolean;
  /** A deploy holds or waits for this source; a large load must not start now. */
  deployActive?: boolean;
}

export type DiskSyncDecision = 'none' | 'auto-reload' | 'prompt-banner';

/**
 * Compute the deterministic hash of an imported workspace's authored substance,
 * excluding `sourceStamp` so refreshing stamp metadata alone does not flip
 * clean-import status.
 */
export function workspaceImportSubstanceHash(ws: ModWorkspace): string {
  const payload = canonicalWorkspaceContentPayload(sanitizeWorkspace(ws));
  if (!payload) return 'empty';
  return fnvHash(stableStringify({ ...payload, sourceStamp: undefined }));
}

/**
 * Determine whether a folder-backed workspace matches its import-time baseline.
 */
export function classifyLocalEditState(ws: ModWorkspace): LocalEditState {
  const stamped = ws.sourceStamp?.importedWorkspaceHash;
  if (typeof stamped !== 'string' || !stamped.trim()) return 'legacy-stamp';
  return workspaceImportSubstanceHash(ws) === stamped ? 'clean' : 'local-edits';
}

/**
 * Whether a copy in this edit state may be replaced from disk without asking.
 * `legacy-stamp` copies cannot prove Studio edits; the replaced copy is archived.
 */
export function mayRefreshFromDiskWithoutAsking(state: LocalEditState | undefined | null): boolean {
  return state === 'clean' || state === 'legacy-stamp';
}

function normalizedSourceDir(dir: unknown): string {
  return typeof dir === 'string' ? dir.trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase() : '';
}

/**
 * True when a stamped folder-backed copy is behind its source folder: the folder's
 * current fingerprint differs from the fingerprint recorded at import. Such a copy
 * must never be mixed with disk files during validation.
 */
export function isStampBehindDisk(stampHash: string | undefined | null, currentDiskHash: string | undefined | null): boolean {
  return typeof stampHash === 'string' && stampHash.length > 0
    && typeof currentDiskHash === 'string' && currentDiskHash.length > 0
    && stampHash !== currentDiskHash;
}

/**
 * A workspace replacement that re-stamps the same source folder with a different
 * fingerprint replaces a copy taken from an older disk state. That replaced copy is
 * archived before the write so it stays recoverable, unless it is a clean disk import:
 * a copy with no Studio edits holds nothing the mod's own history does not, and archiving
 * it on every refresh of a large mod would add a full copy per deploy (DA-2 scale).
 */
export function shouldArchiveReplacedCopy(
  before: ModWorkspace | null | undefined,
  next: Pick<ModWorkspace, 'sourceStamp'> | null | undefined,
): boolean {
  const beforeStamp = before?.sourceStamp;
  const nextStamp = next?.sourceStamp;
  const beforeDir = normalizedSourceDir(beforeStamp?.dir);
  if (!beforeDir || beforeDir !== normalizedSourceDir(nextStamp?.dir)) return false;
  const restamped = typeof beforeStamp?.hash === 'string' && beforeStamp.hash.length > 0
    && typeof nextStamp?.hash === 'string' && nextStamp.hash.length > 0
    && beforeStamp.hash !== nextStamp.hash;
  return restamped && Boolean(before) && classifyLocalEditState(before as ModWorkspace) !== 'clean';
}

/**
 * Compare disk `content.xml` version against the active workspace version using
 * X4's normalized numeric content-version mapping.
 */
export function isContentVersionDrifted(
  diskVersion: string | undefined | null,
  workspaceVersion: string | undefined | null,
): boolean {
  const diskTrimmed = typeof diskVersion === 'string' ? diskVersion.trim() : '';
  if (!diskTrimmed) return false;
  return toContentVersion(diskTrimmed) !== toContentVersion(typeof workspaceVersion === 'string' ? workspaceVersion : '');
}

/**
 * Categorize relative mod file paths into top-level X4 domain counts.
 */
export function classifyDiskFileCounts(relativePaths: readonly string[]): DiskFileCounts {
  const counts: DiskFileCounts = {
    total: 0,
    md: 0,
    aiscripts: 0,
    libraries: 0,
    t: 0,
    ui: 0,
  };
  for (const rawPath of relativePaths) {
    const norm = String(rawPath || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (!norm) continue;
    counts.total += 1;
    if (norm.startsWith('md/')) counts.md += 1;
    else if (norm.startsWith('aiscripts/')) counts.aiscripts += 1;
    else if (norm.startsWith('libraries/')) counts.libraries += 1;
    else if (norm.startsWith('t/')) counts.t += 1;
    else if (norm === 'ui.xml' || norm.startsWith('ui/')) counts.ui += 1;
  }
  return counts;
}

/**
 * Decide whether the Studio should silently adopt newer disk files, show the
 * explicit drift banner, or do nothing.
 */
export function decideDiskSyncAction(params: {
  sourceSync: WorkspaceSourceSyncStatus | null;
  workspace: ModWorkspace;
  hasUnsavedLocalDirty: boolean;
  queuedSyncs: number;
  syncConflict: boolean;
  inFlightReload: boolean;
  dismissedDiskHash: string | null;
  lastFailedAutoReloadHash: string | null;
}): DiskSyncDecision {
  const {
    sourceSync,
    workspace,
    hasUnsavedLocalDirty,
    queuedSyncs,
    syncConflict,
    inFlightReload,
    dismissedDiskHash,
    lastFailedAutoReloadHash,
  } = params;

  if (!sourceSync || !sourceSync.known || sourceSync.inSync !== false) {
    return 'none';
  }

  if (sourceSync.currentHash && workspace.sourceStamp?.hash && sourceSync.currentHash === workspace.sourceStamp.hash) {
    return 'none';
  }

  const clientEditState = classifyLocalEditState(workspace);
  const currentHash = sourceSync.currentHash;
  const canAutoReload = Boolean(
    sourceSync.canAutoSync === true
    && mayRefreshFromDiskWithoutAsking(sourceSync.localEditState)
    && mayRefreshFromDiskWithoutAsking(clientEditState)
    && sourceSync.reimportTarget
    && !hasUnsavedLocalDirty
    && queuedSyncs === 0
    && !syncConflict
    && !inFlightReload
    && currentHash
    && currentHash !== lastFailedAutoReloadHash,
  );
  if (canAutoReload) return 'auto-reload';

  if (currentHash && currentHash === dismissedDiskHash) {
    return 'none';
  }

  return 'prompt-banner';
}

/**
 * A manual "Load disk version" is an explicit replace. When the server head moved since the canvas
 * last saw it (another writer, for example a deploy through the agent API), the compare-and-swap
 * answers head_conflict / snapshot_conflict with the heads it holds now. Adopt them once and retry;
 * the replaced copy is archived and Undo restores it. Auto mode never retries.
 */
export function manualReloadRetryHeads(
  mode: 'auto' | 'manual',
  status: number,
  body: { error?: unknown; currentHead?: unknown; currentSnapshotHash?: unknown } | null | undefined,
): { expectedHead: string; expectedSnapshotHash: string } | null {
  if (mode !== 'manual' || status !== 409 || !body) return null;
  if (body.error !== 'head_conflict' && body.error !== 'snapshot_conflict') return null;
  if (typeof body.currentHead !== 'string' || !body.currentHead
    || typeof body.currentSnapshotHash !== 'string' || !body.currentSnapshotHash) return null;
  return { expectedHead: body.currentHead, expectedSnapshotHash: body.currentSnapshotHash };
}
