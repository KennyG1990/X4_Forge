/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure release-manifest parser, test-hook stripper, content.xml stamper,
 * secret scanner, and SHA-256 bound release receipt builder (`#166`).
 * Intentionally filesystem-free (`0` raw fs calls) so callers control all I/O.
 */

import crypto from 'node:crypto';
import { canonicalJson } from '../../shared/actionReceipt';
import { toContentVersion } from './modCompiler';
import { setContentVersion } from './modDistribution';
import { validateReleaseManifest } from './platformRelease';

export const PROJECT_RELEASE_MANIFEST_PATH = 'forge.release.json' as const;
export const RELEASE_RECEIPT_SCHEMA = 'forge.release-receipt.v1' as const;

export const BUILT_IN_RELEASE_STRIP_PATTERNS: readonly string[] = Object.freeze([
  '.git/**',
  '.github/**',
  '.claude/**',
  '.kilo/**',
  '.forge/**',
  '.worktrees/**',
  '.snapshots/**',
  '.venv/**',
  '__pycache__/**',
  '.pytest_cache/**',
  'node_modules/**',
  'forge.release.json',
  'forge.checks.json',
  'forge.rules.json',
  '.forgeartifact.json',
  '.forgekeep',
  '.gitignore',
  '.gitattributes',
]);

export interface ReleaseStripBlock {
  start: string;
  end: string;
}

export interface ReleaseTargets {
  zip?: { outDir?: string; fileName?: string };
  github?: { repo: string; tag?: string; prerelease?: boolean; draft?: boolean };
  nexus?: { modPageId?: string; storeVersion?: string };
  steam?: { workshopId?: string; previewFile?: string; storeVersion?: string; minorUpdate?: boolean };
}

export interface ParsedReleaseManifest {
  version: 1;
  releaseVersion: string;
  contentVersion: string;
  releaseDate?: string;
  notesFile: string;
  strip: string[];
  stripBlocks: ReleaseStripBlock[];
  runGates: boolean;
  targets: ReleaseTargets;
}

export type ReleaseManifestParseResult =
  | { ok: true; manifest: ParsedReleaseManifest; manifestHash: string }
  | { ok: false; error: string };

export interface ReleaseSecretFinding {
  path: string;
  line: number;
  ruleId: string;
  message: string;
}

export interface ReleaseStageRecord {
  id: string;
  status: 'passed' | 'failed' | 'skipped';
  detail: string;
}

export interface ReleaseVerdictReceiptBody {
  schemaVersion: typeof RELEASE_RECEIPT_SCHEMA;
  modId: string | null;
  verdict: 'pass' | 'fail';
  dryRun: boolean;
  stoppedAtStage: string | null;
  manifestHash: string | null;
  releaseVersion: string | null;
  contentVersion: string | null;
  sourceHash: string | null;
  candidateSourceHash: string | null;
  gateSuiteId: string | null;
  gateSuiteHash: string | null;
  zip: {
    fileName: string | null;
    sha256: string | null;
    sizeBytes: number | null;
    entryCount: number | null;
    diskVerified: boolean;
  };
  secretScan: {
    clean: boolean;
    findings: ReleaseSecretFinding[];
  };
  releaseUrl: string | null;
  published: boolean;
  storeVersions: {
    contentXml: string | null;
    release: string | null;
    nexus: string | null;
    steam: string | null;
  };
  strippedFiles: string[];
  removedBlockCount: number;
  stages: ReleaseStageRecord[];
  createdAt: string;
}

export interface ReleaseVerdictReceipt extends ReleaseVerdictReceiptBody {
  receiptHash: string;
}

function sha256Hex(value: Buffer | string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(obj).filter(k => !allowed.includes(k));
  if (unknown.length > 0) {
    throw new Error(`${label} contains unknown field(s): ${unknown.join(', ')}.`);
  }
}

function safeRelativeFile(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a non-empty relative path.`);
  const norm = value.trim().replace(/\\/g, '/');
  if (!norm || norm.length > 512 || norm.includes('\0') || norm.includes(':') || norm.startsWith('/')) {
    throw new Error(`${label} must be a relative path inside the mod folder.`);
  }
  const parts = norm.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) {
    throw new Error(`${label} cannot contain empty, '.', or '..' path segments.`);
  }
  return norm;
}

function safeStripPattern(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string pattern.`);
  const norm = value.trim().replace(/\\/g, '/');
  if (!norm || norm.length > 512 || norm.includes('\0') || norm.includes(':') || norm.startsWith('/')) {
    throw new Error(`${label} must be a non-empty relative path/glob pattern.`);
  }
  const parts = norm.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) {
    throw new Error(`${label} cannot contain empty, '.', or '..' segments.`);
  }
  return norm;
}

export function parseReleaseManifest(rawText: string): ReleaseManifestParseResult {
  try {
    if (typeof rawText !== 'string' || !rawText.trim() || Buffer.byteLength(rawText, 'utf8') > 256 * 1024) {
      return { ok: false, error: 'forge.release.json must be a non-empty JSON file within 256 KiB.' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
    } catch {
      return { ok: false, error: 'forge.release.json is not valid JSON.' };
    }
    if (!isPlainObject(parsed)) {
      return { ok: false, error: 'forge.release.json root must be a JSON object.' };
    }
    assertAllowedKeys(
      parsed,
      ['version', 'releaseVersion', 'contentVersion', 'releaseDate', 'notesFile', 'strip', 'stripBlocks', 'runGates', 'targets'],
      PROJECT_RELEASE_MANIFEST_PATH,
    );
    if (parsed.version !== 1) {
      throw new Error('forge.release.json requires version: 1.');
    }
    if (typeof parsed.releaseVersion !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(parsed.releaseVersion.trim())) {
      throw new Error('forge.release.json releaseVersion must be a valid version string (1-64 chars).');
    }
    const releaseVersion = parsed.releaseVersion.trim();
    let contentVersion: string;
    if (parsed.contentVersion !== undefined) {
      if (typeof parsed.contentVersion !== 'string' || !/^\d{1,12}$/.test(parsed.contentVersion.trim())) {
        throw new Error('forge.release.json contentVersion must be a positive integer string.');
      }
      contentVersion = String(Math.max(1, parseInt(parsed.contentVersion.trim(), 10)));
    } else {
      contentVersion = toContentVersion(releaseVersion);
    }

    let releaseDate: string | undefined;
    if (parsed.releaseDate !== undefined) {
      if (typeof parsed.releaseDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(parsed.releaseDate.trim())) {
        throw new Error('forge.release.json releaseDate must be YYYY-MM-DD.');
      }
      releaseDate = parsed.releaseDate.trim();
    }

    const notesFile = safeRelativeFile(parsed.notesFile, 'forge.release.json notesFile');

    let strip: string[] = [];
    if (parsed.strip !== undefined) {
      if (!Array.isArray(parsed.strip) || parsed.strip.length > 256) {
        throw new Error('forge.release.json strip must be an array of at most 256 patterns.');
      }
      strip = parsed.strip.map((item, idx) => safeStripPattern(item, `forge.release.json strip[${idx}]`));
    }

    let stripBlocks: ReleaseStripBlock[] = [];
    if (parsed.stripBlocks !== undefined) {
      if (!Array.isArray(parsed.stripBlocks) || parsed.stripBlocks.length > 16) {
        throw new Error('forge.release.json stripBlocks must be an array of at most 16 marker pairs.');
      }
      stripBlocks = parsed.stripBlocks.map((entry, idx) => {
        if (!isPlainObject(entry)) throw new Error(`forge.release.json stripBlocks[${idx}] must be an object.`);
        assertAllowedKeys(entry, ['start', 'end'], `forge.release.json stripBlocks[${idx}]`);
        if (typeof entry.start !== 'string' || typeof entry.end !== 'string') {
          throw new Error(`forge.release.json stripBlocks[${idx}] requires string start and end markers.`);
        }
        const start = entry.start.trim();
        const end = entry.end.trim();
        if (!start || !end || start === end || /[\r\n\0]/.test(start) || /[\r\n\0]/.test(end) || start.length > 128 || end.length > 128) {
          throw new Error(`forge.release.json stripBlocks[${idx}] markers must be distinct single-line strings (1-128 chars).`);
        }
        return { start, end };
      });
    }

    if (parsed.runGates !== undefined && typeof parsed.runGates !== 'boolean') {
      throw new Error('forge.release.json runGates must be boolean.');
    }
    const runGates: boolean = typeof parsed.runGates === 'boolean' ? parsed.runGates : true;

    if (!isPlainObject(parsed.targets) || Object.keys(parsed.targets).length === 0) {
      throw new Error('forge.release.json targets must be a non-empty object.');
    }
    assertAllowedKeys(parsed.targets, ['zip', 'github', 'nexus', 'steam'], 'forge.release.json targets');

    const targets: ReleaseTargets = {};
    if (parsed.targets.zip !== undefined) {
      const z = parsed.targets.zip;
      if (!isPlainObject(z)) throw new Error('targets.zip must be an object.');
      assertAllowedKeys(z, ['outDir', 'fileName'], 'targets.zip');
      if (z.outDir !== undefined && (typeof z.outDir !== 'string' || !z.outDir.trim() || z.outDir.includes('\0'))) {
        throw new Error('targets.zip.outDir must be a non-empty path string.');
      }
      if (z.fileName !== undefined && (typeof z.fileName !== 'string' || !/^[A-Za-z0-9._-]+\.zip$/i.test(z.fileName.trim()))) {
        throw new Error('targets.zip.fileName must be a safe *.zip filename.');
      }
      targets.zip = {
        ...(typeof z.outDir === 'string' ? { outDir: z.outDir.trim() } : {}),
        ...(typeof z.fileName === 'string' ? { fileName: z.fileName.trim() } : {}),
      };
    }

    if (parsed.targets.github !== undefined) {
      const g = parsed.targets.github;
      if (!isPlainObject(g)) throw new Error('targets.github must be an object.');
      assertAllowedKeys(g, ['repo', 'tag', 'prerelease', 'draft'], 'targets.github');
      if (typeof g.repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(g.repo.trim())) {
        throw new Error('targets.github.repo must match owner/name.');
      }
      if (g.tag !== undefined && (typeof g.tag !== 'string' || !/^[A-Za-z0-9._+-]{1,128}$/.test(g.tag.trim()))) {
        throw new Error('targets.github.tag must be a valid tag string.');
      }
      if (g.prerelease !== undefined && typeof g.prerelease !== 'boolean') {
        throw new Error('targets.github.prerelease must be boolean.');
      }
      if (g.draft !== undefined && typeof g.draft !== 'boolean') {
        throw new Error('targets.github.draft must be boolean.');
      }
      targets.github = {
        repo: g.repo.trim(),
        ...(typeof g.tag === 'string' ? { tag: g.tag.trim() } : {}),
        ...(typeof g.prerelease === 'boolean' ? { prerelease: g.prerelease } : {}),
        ...(typeof g.draft === 'boolean' ? { draft: g.draft } : {}),
      };
    }

    if (parsed.targets.nexus !== undefined) {
      const n = parsed.targets.nexus;
      if (!isPlainObject(n)) throw new Error('targets.nexus must be an object.');
      assertAllowedKeys(n, ['modPageId', 'storeVersion'], 'targets.nexus');
      if (n.modPageId !== undefined && (typeof n.modPageId !== 'string' || !/^\d{1,16}$/.test(n.modPageId.trim()))) {
        throw new Error('targets.nexus.modPageId must be digits.');
      }
      if (n.storeVersion !== undefined && (typeof n.storeVersion !== 'string' || !n.storeVersion.trim() || n.storeVersion.length > 64)) {
        throw new Error('targets.nexus.storeVersion must be a non-empty string (<=64 chars).');
      }
      targets.nexus = {
        ...(typeof n.modPageId === 'string' ? { modPageId: n.modPageId.trim() } : {}),
        ...(typeof n.storeVersion === 'string' ? { storeVersion: n.storeVersion.trim() } : {}),
      };
    }

    if (parsed.targets.steam !== undefined) {
      const s = parsed.targets.steam;
      if (!isPlainObject(s)) throw new Error('targets.steam must be an object.');
      assertAllowedKeys(s, ['workshopId', 'previewFile', 'storeVersion', 'minorUpdate'], 'targets.steam');
      if (s.workshopId !== undefined && (typeof s.workshopId !== 'string' || !/^(?:ws_)?\d{1,20}$/i.test(s.workshopId.trim()))) {
        throw new Error('targets.steam.workshopId must be digits or ws_<digits>.');
      }
      if (s.storeVersion !== undefined && (typeof s.storeVersion !== 'string' || !s.storeVersion.trim() || s.storeVersion.length > 64)) {
        throw new Error('targets.steam.storeVersion must be a non-empty string (<=64 chars).');
      }
      if (s.minorUpdate !== undefined && typeof s.minorUpdate !== 'boolean') {
        throw new Error('targets.steam.minorUpdate must be boolean.');
      }
      targets.steam = {
        ...(typeof s.workshopId === 'string' ? { workshopId: s.workshopId.trim() } : {}),
        ...(s.previewFile !== undefined ? { previewFile: safeRelativeFile(s.previewFile, 'targets.steam.previewFile') } : {}),
        ...(typeof s.storeVersion === 'string' ? { storeVersion: s.storeVersion.trim() } : {}),
        ...(typeof s.minorUpdate === 'boolean' ? { minorUpdate: s.minorUpdate } : {}),
      };
    }

    const manifest: ParsedReleaseManifest = {
      version: 1,
      releaseVersion,
      contentVersion,
      ...(releaseDate !== undefined ? { releaseDate } : {}),
      notesFile,
      strip,
      stripBlocks,
      runGates,
      targets,
    };
    return {
      ok: true,
      manifest,
      manifestHash: sha256Hex(canonicalJson(manifest)),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function globToRegex(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const hasSlash = norm.includes('/');
  let regex = hasSlash ? '^' : '^(?:.*/)?';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 2;
        } else {
          regex += '.*';
          i += 1;
        }
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '[^/]';
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  regex += '$';
  return new RegExp(regex, 'i');
}

export function matchesReleaseStripPattern(relPath: string, patterns: readonly string[]): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return patterns.some(pattern => globToRegex(pattern).test(norm));
}

export function stripReleaseDevBlocks(
  text: string,
  blocks: readonly ReleaseStripBlock[],
  filePath: string,
): { ok: true; content: string; removedBlocks: number } | { ok: false; error: string } {
  if (!blocks.length) return { ok: true, content: text, removedBlocks: 0 };
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = /\r?\n$/.test(text);
  const lines = text.split(/\r\n|\n/);
  if (hadTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  let activeBlock: { block: ReleaseStripBlock; startLine: number } | null = null;
  let removedBlocks = 0;
  const kept: string[] = [];

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const lineNo = index + 1;
    if (!activeBlock) {
      const opener = blocks.find(b => line.includes(b.start));
      if (opener) {
        if (line.includes(opener.end)) {
          removedBlocks++;
        } else {
          activeBlock = { block: opener, startLine: lineNo };
        }
        continue;
      }
      const strayCloser = blocks.find(b => line.includes(b.end));
      if (strayCloser) {
        return {
          ok: false,
          error: `${filePath}:${lineNo}: unmatched closing strip marker "${strayCloser.end}".`,
        };
      }
      kept.push(line);
    } else {
      if (line.includes(activeBlock.block.start)) {
        return {
          ok: false,
          error: `${filePath}:${lineNo}: nested opening strip marker "${activeBlock.block.start}" inside open block from line ${activeBlock.startLine}.`,
        };
      }
      if (line.includes(activeBlock.block.end)) {
        removedBlocks++;
        activeBlock = null;
      }
    }
  }

  if (activeBlock) {
    return {
      ok: false,
      error: `${filePath}:${activeBlock.startLine}: unclosed strip marker "${activeBlock.block.start}" missing "${activeBlock.block.end}".`,
    };
  }

  const out = kept.join(eol) + (hadTrailingNewline && kept.length > 0 ? eol : '');
  return { ok: true, content: out, removedBlocks };
}

export function stampReleaseContentXml(
  contentXml: string,
  contentVersion: string,
  releaseDate?: string,
): { ok: true; xml: string } | { ok: false; error: string } {
  const match = /<content\b[^>]*>/i.exec(String(contentXml || ''));
  if (!match) {
    return { ok: false, error: 'content.xml does not contain a <content> element.' };
  }
  let updated = contentXml;
  if (/\bversion\s*=\s*"[^"]*"/i.test(match[0])) {
    updated = setContentVersion(updated, contentVersion);
  } else {
    updated = updated.replace(/<content\b/i, `<content version="${contentVersion}"`);
  }
  if (releaseDate) {
    const openMatch = /<content\b[^>]*>/i.exec(updated);
    if (openMatch && /\bdate\s*=\s*"[^"]*"/i.test(openMatch[0])) {
      updated = updated.replace(/(<content\b[^>]*?\bdate\s*=\s*")[^"]*(")/i, `$1${releaseDate}$2`);
    } else if (openMatch) {
      updated = updated.replace(/<content\b/i, `<content date="${releaseDate}"`);
    }
  }
  const validated = validateReleaseManifest(updated);
  if (!validated.ok) {
    return { ok: false, error: `Stamped content.xml failed release metadata validation: ${validated.errors.join(' ')}` };
  }
  return { ok: true, xml: updated };
}

const SECRET_FILENAME_RE = /(^|\/)(\.env(\..+)?|.*\.pem|.*\.key|.*credentials.*\.json|\.studio-api-token|agent-keys\.json|id_rsa.*|id_ed25519.*)$/i;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const KNOWN_TOKEN_RE = /\b(?:x4fk_[A-Za-z0-9_.-]{8,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+\x2f-]{16,}/;
const SECRET_ASSIGN_RE = /\b(api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password)\s*[:=]\s*["']?([^\s"',;<>]{8,})/i;
const SAFE_SECRET_PLACEHOLDER_RE = /^(?:\$|{|\*|x+|redacted|your[_-]|change[_-]?me|example|placeholder|dummy|none|null|false|true|empty|<|\[redacted)/i;
const LEAKED_HOME_PATH_RE = /(?:[A-Za-z]:\\Users\\[^\\\s"'<>]+|\/(?:Users|home)\/[A-Za-z0-9._-]+\/[^\s"'<>]*)/;

export function scanReleaseSecrets(
  entries: ReadonlyArray<{ path: string; bytes: Buffer }>,
): { clean: boolean; findings: ReleaseSecretFinding[] } {
  const findings: ReleaseSecretFinding[] = [];
  for (const entry of entries) {
    const rel = entry.path.replace(/\\/g, '/');
    if (SECRET_FILENAME_RE.test(rel)) {
      findings.push({
        path: rel,
        line: 0,
        ruleId: 'secret.forbidden_file',
        message: 'Forbidden credential/key file present in release package ([REDACTED]).',
      });
    }
    if (entry.bytes.includes(0)) continue;
    const text = entry.bytes.toString('utf8');
    const lines = text.split(/\r\n|\n/);
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const lineNo = index + 1;
      if (PRIVATE_KEY_RE.test(line)) {
        findings.push({ path: rel, line: lineNo, ruleId: 'secret.private_key_block', message: 'Private key header detected ([REDACTED]).' });
        continue;
      }
      if (KNOWN_TOKEN_RE.test(line)) {
        findings.push({ path: rel, line: lineNo, ruleId: 'secret.api_token', message: 'API or service token literal detected ([REDACTED]).' });
        continue;
      }
      if (BEARER_RE.test(line)) {
        findings.push({ path: rel, line: lineNo, ruleId: 'secret.bearer_credential', message: 'Bearer authorization credential detected ([REDACTED]).' });
        continue;
      }
      const assign = SECRET_ASSIGN_RE.exec(line);
      if (assign && !SAFE_SECRET_PLACEHOLDER_RE.test(assign[2])) {
        findings.push({ path: rel, line: lineNo, ruleId: 'secret.credential_assignment', message: `Hardcoded ${assign[1]} credential assignment detected ([REDACTED]).` });
        continue;
      }
      if (LEAKED_HOME_PATH_RE.test(line)) {
        findings.push({ path: rel, line: lineNo, ruleId: 'privacy.local_home_path', message: 'Local developer home-directory path detected ([REDACTED]).' });
      }
    }
  }
  return { clean: findings.length === 0, findings };
}

export function createReleaseVerdictReceipt(body: ReleaseVerdictReceiptBody): ReleaseVerdictReceipt {
  return {
    ...body,
    receiptHash: sha256Hex(canonicalJson(body)),
  };
}
