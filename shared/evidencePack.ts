/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * evidencePack.ts (#88 v1): a portable, reviewed troubleshooting pack a tester can send an author.
 *
 * Read-only and local: the caller passes text it already read; nothing is uploaded and no source file is
 * written. Every included file is sanitized (user-profile paths, tokens and keys), the finished ZIP bytes are
 * scanned again, and the build REFUSES if anything sensitive survives. Missing pieces are written as
 * explicit "unavailable: reason" entries, never omitted silently. The ZIP is store-only with a fixed
 * timestamp and sorted entries, so identical inputs give identical bytes.
 */
import { crc32 } from 'node:zlib';

export const EVIDENCE_LOG_LINES_BEFORE = 200;
export const EVIDENCE_LOG_LINES_AFTER = 2000;
export const EVIDENCE_LOG_MAX_BYTES = 512 * 1024;

export interface EvidenceInput {
  forgeVersion: string;
  x4Version?: string;
  modId?: string;
  modVersion?: string;
  sourceHash?: string;
  /** Raw deploy receipt JSON text (action receipt); only identity, status and timings are kept. */
  deployReceiptJson?: string;
  /** Raw diagnostics JSON text: an array of findings or an object with `flat`/`findings`. Only counts and codes are kept. */
  diagnosticsJson?: string;
  /** Full game log text. */
  gameLog?: string;
  /** Text that marks the deploy anchor in the log (first matching line wins). */
  logAnchor?: string;
  /** Reproduction steps typed by the user. */
  reproSteps?: string;
  /** OS account name to scrub wherever it appears. */
  osUserName?: string;
}

export interface EvidenceFile { path: string; content: string }
export interface EvidencePack {
  files: EvidenceFile[];
  unavailable: Array<{ item: string; reason: string }>;
  zip: Buffer;
  sha256?: never;
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/x4fk_[0-9a-f]{16,}/gi, '<forge-key>'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer <token>'],
  [/\b(OVSX_PAT|STUDIO_API_TOKEN|GITHUB_TOKEN|API_KEY)\s*[=:]\s*\S+/gi, '$1=<redacted>'],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '<github-token>'],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, '<api-key>'],
  [/("?(?:api[_-]?key|authorization|token|password|secret)"?\s*[:=]\s*)"?[^\s",;}]{6,}"?/gi, '$1"<redacted>"'],
];
const WINDOWS_USER_PATH = /([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s"']+/gi;
const POSIX_USER_PATH = /(\/(?:home|Users)\/)[^/\s"']+/g;

export function sanitizeEvidenceText(text: string, osUserName?: string): string {
  let out = text.replace(WINDOWS_USER_PATH, '$1<user>').replace(POSIX_USER_PATH, '$1<user>');
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  const name = osUserName?.trim();
  if (name && name.length >= 3) out = out.split(name).join('<user>');
  return out;
}

/** True when text still contains something the sanitizer is meant to remove. */
export function evidenceTextLeaks(text: string, osUserName?: string): boolean {
  const userPath = /([A-Za-z]:[\\/]+Users[\\/]+|\/(?:home|Users)\/)(?!<user>)[^\\/\s"']+/i;
  if (userPath.test(text)) return true;
  if (/x4fk_[0-9a-f]{16,}|\bsk-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/i.test(text)) return true;
  if (/\bBearer\s+(?!<token>)[A-Za-z0-9._~+/=-]{8,}/.test(text)) return true;
  const name = osUserName?.trim();
  return Boolean(name && name.length >= 3 && text.includes(name));
}

export function logExcerptAroundAnchor(log: string, anchor?: string): { text: string; note: string } {
  const lines = log.split(/\r?\n/);
  let index = -1;
  if (anchor) index = lines.findIndex(line => line.includes(anchor));
  if (index < 0) {
    const tail = lines.slice(-EVIDENCE_LOG_LINES_AFTER);
    return { text: tail.join('\n'), note: anchor ? `anchor "${anchor}" not found; last ${tail.length} lines` : `no anchor given; last ${tail.length} lines` };
  }
  const start = Math.max(0, index - EVIDENCE_LOG_LINES_BEFORE);
  const slice = lines.slice(start, index + EVIDENCE_LOG_LINES_AFTER + 1);
  return { text: slice.join('\n'), note: `lines ${start + 1}-${start + slice.length} of ${lines.length} around the anchor at line ${index + 1}` };
}

function capBytes(text: string, max: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= max) return { text, truncated: false };
  return { text: `${Buffer.from(text, 'utf8').subarray(0, max).toString('utf8')}\n[truncated at ${max} bytes]`, truncated: true };
}

function summarizeReceipt(json: string): unknown {
  const r = JSON.parse(json) as Record<string, any>;
  return {
    id: r.id, status: r.status, schema: r.schema, route: r.metadata?.route, mode: r.metadata?.mode,
    times: r.times, failure: r.failure, validation: r.validation?.status ? { status: r.validation.status, code: r.validation.code } : undefined,
    after: r.after?.outcome ?? r.after?.status,
  };
}

function summarizeDiagnostics(json: string): unknown {
  const parsed = JSON.parse(json) as any;
  const list: any[] = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.flat) ? parsed.flat : Array.isArray(parsed?.findings) ? parsed.findings : [];
  const bySeverity: Record<string, number> = {};
  const byCode: Record<string, number> = {};
  const byFile: Record<string, number> = {};
  for (const finding of list) {
    bySeverity[finding.severity || 'unknown'] = (bySeverity[finding.severity || 'unknown'] || 0) + 1;
    byCode[finding.code || 'unknown'] = (byCode[finding.code || 'unknown'] || 0) + 1;
    if (finding.filePath) byFile[finding.filePath] = (byFile[finding.filePath] || 0) + 1;
  }
  return { total: list.length, bySeverity, byCode, byFile };
}

/** Deterministic store-only ZIP: sorted entries, fixed DOS timestamp, UTF-8 names, no extras. */
export function zipStore(files: readonly EvidenceFile[]): Buffer {
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const time = 0x0000; // 00:00:00
  const date = (1 << 5) | 1; // 1980-01-01
  for (const file of sorted) {
    const name = Buffer.from(file.path, 'utf8');
    const data = Buffer.from(file.content, 'utf8');
    const crc = crc32(data) >>> 0;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x0800, 6); header.writeUInt16LE(0, 8);
    header.writeUInt16LE(time, 10); header.writeUInt16LE(date, 12); header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(name.length, 26); header.writeUInt16LE(0, 28);
    local.push(header, name, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x0800, 8); entry.writeUInt16LE(0, 10);
    entry.writeUInt16LE(time, 12); entry.writeUInt16LE(date, 14); entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += header.length + name.length + data.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(sorted.length, 8); end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralBytes, end]);
}

export function buildEvidencePack(input: EvidenceInput): EvidencePack {
  const files: EvidenceFile[] = [];
  const unavailable: EvidencePack['unavailable'] = [];
  const add = (path: string, content: string) => files.push({ path, content: sanitizeEvidenceText(content, input.osUserName) });

  if (input.deployReceiptJson?.trim()) {
    try { add('deploy-receipt-summary.json', `${JSON.stringify(summarizeReceipt(input.deployReceiptJson), null, 2)}\n`); }
    catch { unavailable.push({ item: 'deploy receipt', reason: 'the receipt was not valid JSON' }); }
  } else unavailable.push({ item: 'deploy receipt', reason: 'no deploy receipt was supplied (no deploy yet, or not found)' });

  if (input.diagnosticsJson?.trim()) {
    try { add('diagnostics-summary.json', `${JSON.stringify(summarizeDiagnostics(input.diagnosticsJson), null, 2)}\n`); }
    catch { unavailable.push({ item: 'diagnostics summary', reason: 'the diagnostics were not valid JSON' }); }
  } else unavailable.push({ item: 'diagnostics summary', reason: 'no diagnostics were supplied' });

  let logNote = '';
  if (input.gameLog?.trim()) {
    const excerpt = logExcerptAroundAnchor(input.gameLog, input.logAnchor);
    const capped = capBytes(excerpt.text, EVIDENCE_LOG_MAX_BYTES);
    logNote = excerpt.note + (capped.truncated ? '; truncated at the size cap' : '');
    add('game-log-excerpt.txt', `# ${logNote}\n${capped.text}\n`);
  } else unavailable.push({ item: 'game log excerpt', reason: 'no game log was supplied' });

  if (input.reproSteps?.trim()) add('reproduction-steps.txt', `${input.reproSteps.trim()}\n`);
  else unavailable.push({ item: 'reproduction steps', reason: 'the user did not type any' });

  const manifest = {
    schema: 'forge.evidence-pack.v1',
    forgeVersion: input.forgeVersion,
    x4Version: input.x4Version ?? 'unknown',
    mod: { id: input.modId ?? 'unknown', version: input.modVersion ?? 'unknown', sourceHash: input.sourceHash ?? 'unknown' },
    files: files.map(file => file.path).sort(),
    gameLogExcerpt: logNote || undefined,
    unavailable,
    note: 'Read-only local export. Paths and keys were sanitized; review every file before sending.',
  };
  add('manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);

  // Re-scan what will actually be shipped; refuse rather than leak.
  for (const file of files) {
    if (evidenceTextLeaks(file.content, input.osUserName)) {
      throw new Error(`Evidence pack refused: ${file.path} still contains a path or key after sanitizing. Nothing was exported.`);
    }
  }
  const zip = zipStore(files);
  if (evidenceTextLeaks(zip.toString('latin1'), input.osUserName)) {
    throw new Error('Evidence pack refused: the finished archive still contains a path or key. Nothing was exported.');
  }
  return { files, unavailable, zip };
}

export function runEvidencePackSelftest(): { pass: boolean; checks: Array<{ name: string; pass: boolean; detail?: unknown }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: unknown }> = [];
  const ok = (name: string, pass: boolean, detail?: unknown) => checks.push({ name, pass, detail });
  const key = `x4fk_${'a1'.repeat(32)}`;
  const log = [...Array.from({ length: 300 }, (_, i) => `line ${i}`), 'DEPLOY-ANCHOR here', 'error at C:\\Users\\Alice\\AppData\\x.lua', `Authorization: Bearer ${'t0k3n'.repeat(4)}`,
    ...Array.from({ length: 2500 }, (_, i) => `after ${i}`)].join('\n');
  const receipt = JSON.stringify({ id: 'ar_1', status: 'committed', schema: 'forge.action-receipt.v1', metadata: { route: 'POST /x', mode: 'replace' }, times: { preparedAt: 't' }, secretBody: `C:\\Users\\Alice\\mod ${key}` });
  const input: EvidenceInput = {
    forgeVersion: '0.0.101', modId: 'm', modVersion: '5', sourceHash: 'abc', deployReceiptJson: receipt,
    diagnosticsJson: JSON.stringify([{ severity: 'error', code: 'C1', filePath: 'md/a.xml' }, { severity: 'warning', code: 'C1', filePath: 'md/a.xml' }]),
    gameLog: log, logAnchor: 'DEPLOY-ANCHOR', reproSteps: `Opened C:\\Users\\Alice\\Docs and used ${key}. Alice did it.`, osUserName: 'Alice',
  };
  const pack = buildEvidencePack(input);
  const blob = pack.zip.toString('latin1');
  ok('no user path, key, token or account name survives in the ZIP bytes', !/Alice|x4fk_|t0k3nt0k3n|C:\\Users\\(?!<user>)/.test(blob), blob.slice(0, 200));
  ok('log excerpt is bounded around the anchor', (() => {
    const text = pack.files.find(f => f.path === 'game-log-excerpt.txt')!.content;
    return text.includes('DEPLOY-ANCHOR') && text.includes('line 100') && !text.includes('line 99\n') && text.includes('after 1990') && !text.includes('after 2300');
  })());
  ok('receipt keeps identity and status but not the body', (() => {
    const text = pack.files.find(f => f.path === 'deploy-receipt-summary.json')!.content;
    return text.includes('"ar_1"') && text.includes('committed') && !text.includes('secretBody');
  })());
  ok('diagnostics are counts and codes only', pack.files.find(f => f.path === 'diagnostics-summary.json')!.content.includes('"C1": 2'));
  ok('two builds of the same input are byte-identical', pack.zip.equals(buildEvidencePack(input).zip));
  const empty = buildEvidencePack({ forgeVersion: '0.0.101' });
  ok('missing pieces are listed as unavailable with a reason, not omitted',
    empty.unavailable.length === 4 && empty.unavailable.every(u => u.reason.length > 5)
    && JSON.parse(empty.files.find(f => f.path === 'manifest.json')!.content).unavailable.length === 4);
  ok('oversized log is capped with a marker', (() => {
    const big = buildEvidencePack({ forgeVersion: 'v', gameLog: 'x'.repeat(2_000_000) });
    const text = big.files.find(f => f.path === 'game-log-excerpt.txt')!.content;
    return text.includes('[truncated at') && Buffer.byteLength(text) < EVIDENCE_LOG_MAX_BYTES + 400;
  })());
  ok('a missing anchor says so and falls back to the log tail', logExcerptAroundAnchor('a\nb', 'nope').note.includes('not found'));
  ok('invalid receipt JSON becomes an unavailable entry', buildEvidencePack({ forgeVersion: 'v', deployReceiptJson: '{nope' }).unavailable.some(u => u.item === 'deploy receipt' && /valid JSON/.test(u.reason)));
  ok('the leak scan refuses what the sanitizer cannot fix', evidenceTextLeaks('C:\\Users\\Bob\\x') && !evidenceTextLeaks('C:\\Users\\<user>\\x'));
  return { pass: checks.every(c => c.pass), checks };
}
