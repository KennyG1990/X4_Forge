import { classifyPath, type ProjectFile } from './extensionProject';
import type { ValidationEvidence } from './validationEvidence';

const MAX_DIFFERENT_DISK_PATHS = 8;

interface WorkspaceValidationInputOrigins {
  workspaceFiles: number;
  overrideFiles: number;
  diskFiles: number;
  differentDiskFileCount: number;
  differentDiskPaths: string[];
}

export interface WorkspaceValidationInputs extends WorkspaceValidationInputOrigins {
  /**
   * `workspace`: the canvas copy, with disk files filling paths it does not model.
   * `disk`: the copy is behind its source folder, so only the current disk files
   * (plus explicit editor overrides) were validated; the stale copy was not mixed in.
   */
  basis?: 'workspace' | 'disk';
  sourceHash?: string;
  sourceHashScope?: ValidationEvidence['hashScope'];
  diskSource: 'unlinked' | 'unavailable' | 'read';
  skippedDiskFiles: number;
  /** Studio attaches the retained ID to the matching displayed response. */
  resultId?: string;
}

/** The generated manifest has already been overlaid with the request's overrides. */
export function selectWorkspaceValidationFiles(
  files: Readonly<Record<string, string>>,
  diskFiles: readonly ProjectFile[],
  overridePaths?: ReadonlySet<string>,
  options: { diskAuthoritative?: boolean } = {},
) {
  if (options.diskAuthoritative) return selectDiskAuthoritativeFiles(files, diskFiles, overridePaths);
  const byPath = new Map<string, ProjectFile>(
    Object.entries(files).map(([filePath, content]) => [filePath.toLowerCase(), {
      path: filePath, kind: classifyPath(filePath), content: String(content),
    }]),
  );
  const origins: WorkspaceValidationInputOrigins | undefined = overridePaths && {
    workspaceFiles: byPath.size, overrideFiles: 0, diskFiles: 0,
    differentDiskFileCount: 0, differentDiskPaths: [],
  };
  if (origins) {
    for (const file of byPath.values()) {
      if (overridePaths?.has(file.path)) origins.overrideFiles++;
    }
    origins.workspaceFiles -= origins.overrideFiles;
  }
  const diskKeys = origins ? new Set<string>() : undefined;
  for (const file of diskFiles) {
    const key = file.path.toLowerCase();
    const selected = byPath.get(key);
    if (!selected) {
      byPath.set(key, file);
      if (origins) {
        if (typeof file.content === 'string') origins.diskFiles++;
        diskKeys?.add(key);
      }
    } else if (origins && !diskKeys?.has(key) && typeof file.content === 'string' && selected.content !== file.content) {
      origins.differentDiskFileCount++;
      if (origins.differentDiskPaths.length < MAX_DIFFERENT_DISK_PATHS) origins.differentDiskPaths.push(file.path);
    }
  }
  return { byPath, origins };
}

/**
 * DA-2 (#140): a copy that is behind disk is never mixed with disk files. Validate the
 * current disk files only; explicit editor overrides (unsaved buffers for named paths)
 * still win for their own paths because the author is looking at them right now.
 */
function selectDiskAuthoritativeFiles(
  files: Readonly<Record<string, string>>,
  diskFiles: readonly ProjectFile[],
  overridePaths?: ReadonlySet<string>,
) {
  const byPath = new Map<string, ProjectFile>();
  for (const file of diskFiles) byPath.set(file.path.toLowerCase(), file);
  let overrideFiles = 0;
  const differentDiskPaths: string[] = [];
  let differentDiskFileCount = 0;
  for (const [filePath, content] of Object.entries(files)) {
    if (!overridePaths?.has(filePath)) continue;
    const disk = byPath.get(filePath.toLowerCase());
    // An unsaved editor buffer that differs from the disk file is still reported as such.
    if (disk && typeof disk.content === 'string' && disk.content !== String(content)) {
      differentDiskFileCount++;
      if (differentDiskPaths.length < MAX_DIFFERENT_DISK_PATHS) differentDiskPaths.push(filePath);
    }
    byPath.set(filePath.toLowerCase(), { path: filePath, kind: classifyPath(filePath), content: String(content) });
    overrideFiles++;
  }
  const origins: WorkspaceValidationInputOrigins | undefined = overridePaths && {
    workspaceFiles: 0,
    overrideFiles,
    diskFiles: diskFiles.filter(file => typeof file.content === 'string').length,
    differentDiskFileCount,
    differentDiskPaths,
  };
  return { byPath, origins };
}
