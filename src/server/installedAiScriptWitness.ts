/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Read-only scanner for installed extension `aiscripts/*.xml` execution witnesses
 * (`[FORGE-AI-SCRIPT]`) correlated against the fenced X4 debug log (#143 Phase 2C).
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseCatManifest } from '../../shared/x4CatalogManifest';
import { readContentManifestIdentity } from '../lib/validationEvidence';
import {
  createAiScriptWitnessLogFold,
  emptyAiScriptWitnessSummary,
  extractAiScriptWitnessDeclaration,
  findAiScriptAliasCollision,
  summarizeAiScriptWitness,
  type AiScriptWitnessDeclaration,
  type AiScriptWitnessLogState,
  type AiScriptWitnessSummary,
} from '../lib/aiScriptWitness';
import { createGameLogEvidenceReader, type GameLogDeployFence } from './gameLogLoadEvidence';
import { MAX_INSTALLED_ROOT_FILE_BYTES } from './installedExtensionRootFiles';

const MAX_AI_SCRIPT_FILES = 128;
const MAX_AI_SCRIPT_BYTES = 4 * 1024 * 1024;
const MAX_CAT_INDEX_BYTES = 1024 * 1024;

const aiWitnessReader = createGameLogEvidenceReader<AiScriptWitnessLogState>();

function pathKey(value: string): string {
  const absolute = path.resolve(value);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function isWithinRoot(realRoot: string, realCandidate: string): boolean {
  const rel = path.relative(pathKey(realRoot), pathKey(realCandidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function sameStamp(before: fs.BigIntStats, after: fs.BigIntStats): boolean {
  return before.dev === after.dev
    && before.ino === after.ino
    && before.size === after.size
    && before.mtimeNs === after.mtimeNs
    && before.ctimeNs === after.ctimeNs;
}

function readContainedRegularUtf8(
  absFile: string,
  expectedRoot: string,
  maxBytes: number,
  label: string,
): string {
  const before = fs.lstatSync(absFile, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error(`${label} must be a regular file.`);
  }
  const realFile = fs.realpathSync.native(absFile);
  if (!isWithinRoot(expectedRoot, realFile) || pathKey(realFile) !== pathKey(absFile)) {
    throw new Error(`${label} escaped contained directory.`);
  }
  const len = Number(before.size);
  if (!Number.isSafeInteger(len) || len < 0 || len > maxBytes) {
    throw new Error(`${label} exceeds the ${maxBytes}-byte read limit.`);
  }
  const fd = fs.openSync(absFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameStamp(before, opened)) {
      throw new Error(`${label} changed while being read.`);
    }
    const bytes = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const count = fs.readSync(fd, bytes, offset, len - offset, offset);
      if (count <= 0) throw new Error(`${label} ended before expected length.`);
      offset += count;
    }
    if (!sameStamp(before, fs.fstatSync(fd, { bigint: true }))) {
      throw new Error(`${label} changed while being read.`);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
  } finally {
    fs.closeSync(fd);
  }
}

export type InstalledAiScriptWitnessResult =
  | (AiScriptWitnessSummary & {
      logScan?: {
        bytesScanned: number;
        scannedFromByte: number;
        recentTailStartByte: number;
      };
    })
  | null;

export function installedAiScriptWitness({
  extensionsRoot,
  target,
  modId,
  logPath,
  fence,
}: {
  extensionsRoot: string;
  target: string;
  modId: string;
  logPath: string;
  fence?: GameLogDeployFence;
}): InstalledAiScriptWitnessResult {
  const expectedId = modId.toLowerCase();
  const folder = path.basename(target);
  if (!/^[a-z0-9_-][a-z0-9_.-]{0,127}$/i.test(expectedId) || !/^[a-z0-9_-][a-z0-9_.-]{0,127}$/i.test(folder)) {
    return null;
  }

  const subject = pathKey(target);
  const invalidate = () => {
    if (logPath) aiWitnessReader.invalidate(logPath, subject, fence);
  };
  const windowUnavailable = (detail: string): AiScriptWitnessSummary => {
    invalidate();
    return {
      ...emptyAiScriptWitnessSummary(),
      configured: true,
      status: 'window-unavailable',
      detail,
    };
  };
  const invalidWitness = (detail: string, installedScripts = 0): AiScriptWitnessSummary => {
    invalidate();
    return {
      ...emptyAiScriptWitnessSummary(),
      configured: true,
      status: 'invalid-witness',
      installedScripts,
      detail,
    };
  };

  try {
    if (!fs.lstatSync(extensionsRoot, { throwIfNoEntry: false })?.isDirectory()) return null;
    const root = fs.realpathSync.native(extensionsRoot);
    if (![pathKey(extensionsRoot), pathKey(root)].includes(pathKey(path.dirname(target)))) return null;

    const installed = path.join(root, folder);
    const directory = fs.lstatSync(installed, { throwIfNoEntry: false });
    if (!directory) {
      invalidate();
      return null;
    }
    const realInstalled = fs.realpathSync.native(installed);
    if (!directory.isDirectory() || directory.isSymbolicLink() || pathKey(realInstalled) !== pathKey(installed)) {
      return windowUnavailable('The installed extension folder could not be verified.');
    }

    const topNames = fs.readdirSync(realInstalled);
    const contentName = topNames.find(name => name.toLowerCase() === 'content.xml');
    if (!contentName) {
      return windowUnavailable('The installed extension identity could not be verified.');
    }
    const content = readContainedRegularUtf8(
      path.join(realInstalled, contentName),
      realInstalled,
      MAX_INSTALLED_ROOT_FILE_BYTES,
      'Installed content.xml',
    );
    const owner = readContentManifestIdentity(content)?.modId.toLowerCase();
    if (!owner || !/^[a-z0-9_-][a-z0-9_.-]{0,127}$/i.test(owner) || owner !== expectedId) {
      return windowUnavailable('The installed extension identity does not match the AI script witness subject.');
    }

    const aiDirName = topNames.find(name => name.toLowerCase() === 'aiscripts');
    const catNames = topNames.filter(name => /\.cat$/i.test(name)).sort((a, b) => a.localeCompare(b));
    if (catNames.length > 0) {
      const packedMsg = 'Packed catalog AI scripts prevent loose witness verification without active-game catalog precedence.';
      if (aiDirName) {
        return windowUnavailable(packedMsg);
      }
      let remainingIndexBytes = MAX_CAT_INDEX_BYTES;
      for (const catName of catNames) {
        const catPath = path.join(realInstalled, catName);
        const catStat = fs.lstatSync(catPath, { throwIfNoEntry: false });
        if (!catStat || !catStat.isFile() || catStat.isSymbolicLink() || Number(catStat.size) > remainingIndexBytes) {
          return windowUnavailable(packedMsg);
        }
        remainingIndexBytes -= Number(catStat.size);
        const catText = readContainedRegularUtf8(catPath, realInstalled, MAX_CAT_INDEX_BYTES, `Installed ${catName}`);
        const entries = parseCatManifest(catText, { strict: true, maxEntries: 16_384 });
        if (entries.some(entry => /^aiscripts\//i.test(entry.name.replace(/\\/g, '/')))) {
          return windowUnavailable(packedMsg);
        }
      }
      invalidate();
      return null;
    }

    if (!aiDirName) {
      invalidate();
      return null;
    }

    const aiRoot = path.join(realInstalled, aiDirName);
    const aiRootStat = fs.lstatSync(aiRoot, { throwIfNoEntry: false });
    if (!aiRootStat) {
      invalidate();
      return null;
    }
    const realAiRoot = fs.realpathSync.native(aiRoot);
    if (!aiRootStat.isDirectory() || aiRootStat.isSymbolicLink() || pathKey(realAiRoot) !== pathKey(aiRoot)) {
      return windowUnavailable('Installed aiscripts directory must be a regular directory.');
    }

    const xmlFiles: Array<{ relPath: string; absPath: string }> = [];
    const walkDir = (dirAbs: string, relPrefix: string): void => {
      const names = fs.readdirSync(dirAbs).sort((a, b) => a.localeCompare(b));
      for (const name of names) {
        const entryAbs = path.join(dirAbs, name);
        const entryStat = fs.lstatSync(entryAbs, { throwIfNoEntry: false });
        if (!entryStat || entryStat.isSymbolicLink()) {
          throw new Error(`Installed aiscripts entry '${relPrefix}/${name}' cannot be a symbolic link.`);
        }
        const entryReal = fs.realpathSync.native(entryAbs);
        if (!isWithinRoot(realAiRoot, entryReal) || pathKey(entryReal) !== pathKey(entryAbs)) {
          throw new Error(`Installed aiscripts entry '${relPrefix}/${name}' escaped contained directory.`);
        }
        const relPath = `${relPrefix}/${name}`;
        if (entryStat.isDirectory()) {
          walkDir(entryReal, relPath);
        } else if (entryStat.isFile() && /\.xml$/i.test(name)) {
          xmlFiles.push({ relPath, absPath: entryAbs });
          if (xmlFiles.length > MAX_AI_SCRIPT_FILES) {
            throw new Error(`Installed aiscripts exceeds the ${MAX_AI_SCRIPT_FILES}-file witness limit.`);
          }
        }
      }
    };
    walkDir(realAiRoot, 'aiscripts');

    const installedScripts = xmlFiles.length;
    if (installedScripts === 0) {
      invalidate();
      return null;
    }

    const declarations: AiScriptWitnessDeclaration[] = [];
    for (const file of xmlFiles) {
      const xmlText = readContainedRegularUtf8(file.absPath, realAiRoot, MAX_AI_SCRIPT_BYTES, file.relPath);
      const parsed = extractAiScriptWitnessDeclaration(file.relPath, xmlText, owner);
      if (parsed.status === 'invalid') {
        return invalidWitness(parsed.detail, installedScripts);
      }
      if (parsed.status === 'declared') {
        declarations.push(parsed.declaration);
      }
    }

    const collision = findAiScriptAliasCollision(declarations);
    if (collision) {
      return invalidWitness(collision, installedScripts);
    }

    if (declarations.length === 0) {
      invalidate();
      return null;
    }

    const fold = createAiScriptWitnessLogFold(owner, declarations);
    if (!logPath) {
      return summarizeAiScriptWitness(installedScripts, declarations, fold.initial());
    }

    const revision = createHash('sha256')
      .update(JSON.stringify([content, ...declarations]))
      .digest('hex');
    const scan = aiWitnessReader.read(logPath, subject, fold, fence, { revision, observationOnly: true });
    if (!scan.deployCoverage) {
      return {
        ...summarizeAiScriptWitness(installedScripts, declarations, fold.initial()),
        status: 'window-unavailable',
        detail: 'Deploy log boundary unavailable; AI script execution witness cannot be verified against this deploy.',
      };
    }

    return {
      ...summarizeAiScriptWitness(installedScripts, declarations, scan.evidence),
      logScan: {
        bytesScanned: scan.bytesScanned,
        scannedFromByte: scan.from,
        recentTailStartByte: scan.tailStartByte,
      },
    };
  } catch (error: unknown) {
    return windowUnavailable(
      error instanceof Error
        ? error.message
        : 'Installed AI scripts or the log window could not be read.',
    );
  }
}
