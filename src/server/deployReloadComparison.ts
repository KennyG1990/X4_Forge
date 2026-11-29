import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { ArtifactEntry } from '../lib/artifactPipeline';
import { extractAiScriptWitnessDeclaration } from '../lib/aiScriptWitness';
import {
  classifyDeployReloadAdvisory,
  compareMdCueParents,
  type DeployLuaRegistrationSummary,
  type DeployReloadAdvisory,
  type MdCueParentRestructure,
} from '../lib/deployReloadAdvisory';
import type { DeployFormat } from '../lib/deployFormat';
import type { DeploymentSnapshot } from './deploymentSnapshot';

const EXTENSION_CATALOG_PART = /^(?:ext|subst)_(?:\d{2}(?:_diff_v\d{3,})?|v\d{3,})\.(cat|dat)$/i;
const MAX_COMPARE_BYTES = 16 * 1024 * 1024;
const MAX_MD_XML_BYTES = 4 * 1024 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/i;

function pathKey(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function isWithinRoot(realRoot: string, realCandidate: string): boolean {
  const rel = path.relative(pathKey(realRoot), pathKey(realCandidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function sha256Hex(input: Buffer | string): string {
  return createHash('sha256').update(input).digest('hex');
}

function decodeUtf8Strict(bytes: Buffer): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function readContainedTargetFile(
  realTargetRoot: string,
  relativePath: string,
): { found: false } | { found: true; bytes: Buffer } {
  const segments = relativePath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (!segments.length || segments.some(s => s === '.' || s === '..')) {
    throw new Error(`Invalid relative deployment path '${relativePath}'.`);
  }
  let current = realTargetRoot;
  for (let i = 0; i < segments.length - 1; i++) {
    current = path.join(current, segments[i]);
    const dirStat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!dirStat) return { found: false };
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new Error(`Installed deployment directory '${relativePath}' is not a regular directory.`);
    }
    const realDir = fs.realpathSync.native(current);
    if (!isWithinRoot(realTargetRoot, realDir)) {
      throw new Error(`Installed deployment directory '${relativePath}' escaped target root.`);
    }
    current = realDir;
  }

  const filePath = path.join(current, segments[segments.length - 1]);
  const before = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  if (!before) return { found: false };
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error(`Installed deployment file '${relativePath}' is not a regular file.`);
  }
  const realFile = fs.realpathSync.native(filePath);
  if (!isWithinRoot(realTargetRoot, realFile)) {
    throw new Error(`Installed deployment file '${relativePath}' escaped target root.`);
  }
  if (Number(before.size) > MAX_COMPARE_BYTES) {
    throw new Error(`Installed deployment file '${relativePath}' exceeds comparison size limit.`);
  }

  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.size !== before.size || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error(`Installed deployment file '${relativePath}' changed during read.`);
    }
    const len = Number(opened.size);
    const bytes = Buffer.allocUnsafe(len);
    let read = 0;
    while (read < len) {
      const n = fs.readSync(fd, bytes, read, len - read, read);
      if (!n) throw new Error(`Installed deployment file '${relativePath}' ended before expected size.`);
      read += n;
    }
    return { found: true, bytes };
  } finally {
    fs.closeSync(fd);
  }
}

export interface ReloadSnapshotInput {
  manifest: Pick<DeploymentSnapshot['manifest'], 'format'>;
  files: ReadonlyArray<{ path: string; content?: string }>;
  plan: {
    entries: ReadonlyArray<Pick<ArtifactEntry, 'path' | 'size'> & { sha256?: string; sourcePath?: string }>;
  };
}

export interface ReloadEffectInput {
  added: ReadonlyArray<{ path: string; bytes: number }>;
  overwritten: ReadonlyArray<{ path: string; bytes: number; wasBytes: number }>;
  deleted: ReadonlyArray<{ path: string; bytes: number }>;
  preserved: readonly string[];
  format?: DeployFormat;
}

/**
 * Compare planned deployment bytes against the installed extension target (read-only)
 * to classify the exact X4 reload / savegame-load / post-load /reloadui need.
 */
export function previewDeployReloadAdvisory(
  snapshot: ReloadSnapshotInput,
  targetRoot: string,
  deploymentEffect: ReloadEffectInput,
  luaRegistration: DeployLuaRegistrationSummary,
): DeployReloadAdvisory {
  if (luaRegistration?.status === 'unavailable') {
    return { status: 'unavailable', detail: luaRegistration.detail };
  }

  try {
    const rootStat = fs.lstatSync(targetRoot, { throwIfNoEntry: false });
    if (!rootStat) {
      return classifyDeployReloadAdvisory({
        firstInstall: true,
        catalogChanged: false,
        addedPaths: deploymentEffect.added.map(entry => entry.path),
        modifiedPaths: [],
        deletedPaths: [],
        luaRegistration,
        mdCueComparison: { status: 'checked', restructures: [] },
      });
    }
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return {
        status: 'unavailable',
        detail: 'Deployment target is not a regular directory; reload classification unavailable.',
      };
    }
    const realTarget = fs.realpathSync.native(targetRoot);
    if (pathKey(realTarget) !== pathKey(path.resolve(targetRoot))) {
      return {
        status: 'unavailable',
        detail: 'Deployment target aliases another directory; reload classification unavailable.',
      };
    }

    const format = snapshot.manifest.format;
    const deletedPaths = deploymentEffect.deleted.map(entry => entry.path);
    const topNames = fs.readdirSync(realTarget);

    if (format === 'catalog') {
      const catalogTouched =
        deploymentEffect.added.some(f => EXTENSION_CATALOG_PART.test(f.path))
        || deploymentEffect.overwritten.some(f => EXTENSION_CATALOG_PART.test(f.path))
        || deletedPaths.some(p => EXTENSION_CATALOG_PART.test(p));
      if (catalogTouched) {
        return classifyDeployReloadAdvisory({
          firstInstall: false,
          catalogChanged: true,
          addedPaths: deploymentEffect.added.map(f => f.path),
          modifiedPaths: deploymentEffect.overwritten.map(f => f.path),
          deletedPaths,
          luaRegistration,
          mdCueComparison: { status: 'checked', restructures: [] },
        });
      }
      return classifyDeployReloadAdvisory({
        firstInstall: false,
        catalogChanged: false,
        addedPaths: deploymentEffect.added.map(f => f.path),
        modifiedPaths: deploymentEffect.overwritten.map(f => f.path),
        deletedPaths,
        luaRegistration,
        mdCueComparison: { status: 'checked', restructures: [] },
      });
    }

    if (
      topNames.some(name => EXTENSION_CATALOG_PART.test(name))
      || deploymentEffect.preserved.some(name => EXTENSION_CATALOG_PART.test(name))
      || snapshot.plan.entries.some(entry => EXTENSION_CATALOG_PART.test(entry.path))
    ) {
      return {
        status: 'unavailable',
        detail: 'Mixed loose and packed extension catalogs prevent exact reload classification.',
      };
    }

    const fileContentByPath = new Map<string, string>();
    for (const f of snapshot.files) {
      if (typeof f.content === 'string') {
        fileContentByPath.set(pathKey(f.path), f.content);
      }
    }

    const addedPaths: string[] = [];
    const modifiedPaths: string[] = [];
    const restructures: MdCueParentRestructure[] = [];
    const unchangedAiScriptWitnesses: string[] = [];

    for (const entry of snapshot.plan.entries) {
      const key = pathKey(entry.path);
      let plannedText = fileContentByPath.get(key);
      let plannedSha = entry.sha256 && SHA256_RE.test(entry.sha256) ? entry.sha256.toLowerCase() : '';
      if (!plannedSha && plannedText !== undefined) {
        plannedSha = sha256Hex(plannedText);
      }
      if (!plannedSha && entry.sourcePath && fs.existsSync(entry.sourcePath)) {
        const plannedBytes = fs.readFileSync(entry.sourcePath);
        plannedSha = sha256Hex(plannedBytes);
        if (plannedText === undefined && /^(?:md|aiscripts)\/.+\.xml$/i.test(entry.path) && plannedBytes.length <= MAX_MD_XML_BYTES) {
          plannedText = decodeUtf8Strict(plannedBytes);
        }
      }
      if (!plannedSha) {
        return {
          status: 'unavailable',
          detail: `Could not verify planned hash for '${entry.path}' to classify reload.`,
        };
      }

      const installed = readContainedTargetFile(realTarget, entry.path);
      if (!installed.found) {
        addedPaths.push(entry.path);
        continue;
      }
      if (installed.bytes.length === entry.size && sha256Hex(installed.bytes) === plannedSha) {
        continue;
      }
      modifiedPaths.push(entry.path);

      if (/^md\/.+\.xml$/i.test(entry.path)) {
        if (installed.bytes.length > MAX_MD_XML_BYTES || plannedText === undefined) {
          return {
            status: 'unavailable',
            detail: `Could not read MD XML in ${entry.path} to verify cue hierarchy.`,
          };
        }
        const priorXml = decodeUtf8Strict(installed.bytes);
        const cmp = compareMdCueParents(entry.path, priorXml, plannedText);
        if (cmp.status === 'unavailable') {
          return { status: 'unavailable', detail: cmp.detail };
        }
        restructures.push(...cmp.restructures);
      } else if (/^aiscripts\/.+\.xml$/i.test(entry.path)) {
        if (plannedText === undefined && entry.sourcePath && fs.existsSync(entry.sourcePath)) {
          const plannedStat = fs.lstatSync(entry.sourcePath, { throwIfNoEntry: false });
          if (plannedStat && plannedStat.isFile() && !plannedStat.isSymbolicLink() && plannedStat.size <= MAX_MD_XML_BYTES) {
            plannedText = decodeUtf8Strict(fs.readFileSync(entry.sourcePath));
          }
        }
        if (installed.bytes.length <= MAX_MD_XML_BYTES && plannedText !== undefined) {
          const priorDecl = extractAiScriptWitnessDeclaration(entry.path, decodeUtf8Strict(installed.bytes));
          const nextDecl = extractAiScriptWitnessDeclaration(entry.path, plannedText);
          if (
            priorDecl.status === 'declared'
            && nextDecl.status === 'declared'
            && priorDecl.declaration.kind === nextDecl.declaration.kind
            && priorDecl.declaration.token === nextDecl.declaration.token
          ) {
            unchangedAiScriptWitnesses.push(entry.path);
          }
        }
      }
    }

    return classifyDeployReloadAdvisory({
      firstInstall: false,
      catalogChanged: false,
      addedPaths,
      modifiedPaths,
      deletedPaths,
      luaRegistration,
      mdCueComparison: { status: 'checked', restructures },
      unchangedAiScriptWitnesses,
    });
  } catch (error: unknown) {
    return {
      status: 'unavailable',
      detail: error instanceof Error ? error.message : 'Forge could not compare installed vs planned files for reload advice.',
    };
  }
}
