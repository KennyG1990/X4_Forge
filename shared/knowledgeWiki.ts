/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * knowledgeWiki.ts: pure rules for the read side of the Forge knowledge wiki (docs/KNOWLEDGE-WIKI.md).
 * The published wiki carries an `index.json` manifest produced by the publishing workflow. A client trusts the
 * manifest only for what to fetch and verifies every page against the hash listed in it.
 */
import crypto from 'node:crypto';

export const KNOWLEDGE_WIKI_SCHEMA = 'forge.knowledge-wiki.v1';
export const KNOWLEDGE_MAX_MANIFEST_BYTES = 256 * 1024;
export const KNOWLEDGE_MAX_PAGES = 500;
export const KNOWLEDGE_MAX_PAGE_BYTES = 128 * 1024;
export const KNOWLEDGE_CATEGORIES = ['mdscript', 'aiscript', 'xmlpatch', 'luaui', 'wares', 'jobs', 'reference'] as const;
export const KNOWLEDGE_TIERS = ['valid', 'game-proven', 'perf-measured'] as const;
export type KnowledgeCategory = (typeof KNOWLEDGE_CATEGORIES)[number];
export type KnowledgeTier = (typeof KNOWLEDGE_TIERS)[number];

export interface KnowledgePageEntry {
  id: string;
  title: string;
  category: KnowledgeCategory;
  tier: KnowledgeTier;
  /** Page file name in the wiki repository, e.g. `md-order-dispatch.md`. */
  path: string;
  sha256: string;
  bytes: number;
  updatedAt: string;
}
export interface KnowledgeManifest { schema: typeof KNOWLEDGE_WIKI_SCHEMA; generatedAt: string; pages: KnowledgePageEntry[] }
export type ManifestResult = { ok: true; manifest: KnowledgeManifest } | { ok: false; reason: string };

const SAFE_NAME = /^[a-z0-9][a-z0-9._-]{0,95}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export function isSafePageFile(name: unknown): name is string {
  return typeof name === 'string' && SAFE_NAME.test(name) && !name.includes('..') && /\.md$/.test(name);
}

/** Strict manifest validation: anything unexpected rejects the whole manifest (the cache is kept instead). */
export function parseKnowledgeManifest(text: string): ManifestResult {
  if (Buffer.byteLength(text, 'utf8') > KNOWLEDGE_MAX_MANIFEST_BYTES) return { ok: false, reason: 'The manifest is larger than the allowed size.' };
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { ok: false, reason: 'The manifest is not valid JSON.' }; }
  const m = raw as Partial<KnowledgeManifest> | null;
  if (!m || typeof m !== 'object' || m.schema !== KNOWLEDGE_WIKI_SCHEMA) return { ok: false, reason: 'Unknown manifest schema.' };
  if (typeof m.generatedAt !== 'string' || !Array.isArray(m.pages)) return { ok: false, reason: 'The manifest is missing required fields.' };
  if (m.pages.length > KNOWLEDGE_MAX_PAGES) return { ok: false, reason: 'The manifest lists too many pages.' };
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  const pages: KnowledgePageEntry[] = [];
  for (const p of m.pages as Array<Partial<KnowledgePageEntry>>) {
    if (!p || typeof p !== 'object') return { ok: false, reason: 'A page entry is not an object.' };
    if (typeof p.id !== 'string' || !SAFE_NAME.test(p.id)) return { ok: false, reason: 'A page id is not allowed.' };
    if (!isSafePageFile(p.path)) return { ok: false, reason: `Page "${p.id}" has an unsafe file name.` };
    if (typeof p.title !== 'string' || !p.title.trim() || p.title.length > 160) return { ok: false, reason: `Page "${p.id}" has an invalid title.` };
    if (!KNOWLEDGE_CATEGORIES.includes(p.category as KnowledgeCategory)) return { ok: false, reason: `Page "${p.id}" has an unknown category.` };
    if (!KNOWLEDGE_TIERS.includes(p.tier as KnowledgeTier)) return { ok: false, reason: `Page "${p.id}" has an unknown tier.` };
    if (typeof p.sha256 !== 'string' || !SHA256.test(p.sha256)) return { ok: false, reason: `Page "${p.id}" has an invalid hash.` };
    if (!Number.isSafeInteger(p.bytes) || (p.bytes as number) < 0 || (p.bytes as number) > KNOWLEDGE_MAX_PAGE_BYTES) return { ok: false, reason: `Page "${p.id}" has an invalid or oversized length.` };
    if (typeof p.updatedAt !== 'string') return { ok: false, reason: `Page "${p.id}" has no update time.` };
    if (seenIds.has(p.id) || seenPaths.has(p.path)) return { ok: false, reason: `Page "${p.id}" is listed twice.` };
    seenIds.add(p.id);
    seenPaths.add(p.path);
    pages.push({ id: p.id, title: p.title.trim(), category: p.category as KnowledgeCategory, tier: p.tier as KnowledgeTier, path: p.path, sha256: p.sha256, bytes: p.bytes as number, updatedAt: p.updatedAt });
  }
  return { ok: true, manifest: { schema: KNOWLEDGE_WIKI_SCHEMA, generatedAt: m.generatedAt, pages } };
}

export function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** A fetched page is accepted only when its size and hash match its manifest entry exactly. */
export function verifyKnowledgePage(entry: KnowledgePageEntry, body: Buffer): { ok: true } | { ok: false; reason: string } {
  if (body.length !== entry.bytes) return { ok: false, reason: `Page "${entry.id}" has the wrong length.` };
  if (sha256Hex(body) !== entry.sha256) return { ok: false, reason: `Page "${entry.id}" does not match its listed hash.` };
  return { ok: true };
}

/** Which manifest pages need fetching, given the hashes already cached. */
export function pagesToFetch(manifest: KnowledgeManifest, cachedHashes: Readonly<Record<string, string>>): KnowledgePageEntry[] {
  return manifest.pages.filter(page => cachedHashes[page.id] !== page.sha256);
}
