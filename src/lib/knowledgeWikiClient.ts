/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * knowledgeWikiClient.ts: read-only pull of the published Forge knowledge wiki into a Forge-owned cache
 * (docs/KNOWLEDGE-WIKI.md). It only ever fetches over HTTPS GET and writes only inside the cache folder through the
 * shared atomic writer. No credential is used or accepted. Offline or on any failure the last good cache is kept.
 */
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './workspaceState';
import {
  KNOWLEDGE_MAX_MANIFEST_BYTES,
  KNOWLEDGE_MAX_PAGE_BYTES,
  pagesToFetch,
  parseKnowledgeManifest,
  verifyKnowledgePage,
  type KnowledgeManifest,
} from '../../shared/knowledgeWiki';

export const KNOWLEDGE_WIKI_DEFAULT_BASE = 'https://raw.githubusercontent.com/wiki/KennyG1990/X4_Forge';

export interface KnowledgePullResult {
  status: 'updated' | 'unchanged' | 'offline' | 'not-published' | 'rejected';
  reason?: string;
  pages: number;
  fetched: number;
  dropped: string[];
  manifestGeneratedAt?: string;
}
export interface KnowledgeFetch { (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }): Promise<{ status: number; headers: { get(name: string): string | null }; arrayBuffer(): Promise<ArrayBuffer> }> }

interface CacheState { etag?: string; hashes: Record<string, string>; manifestGeneratedAt?: string }

const readJson = <T>(file: string): T | undefined => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return undefined; } };
const statePath = (dir: string) => path.join(dir, 'state.json');
const manifestPath = (dir: string) => path.join(dir, 'index.json');
const pagePath = (dir: string, file: string) => path.join(dir, 'pages', file);

async function getBytes(fetchImpl: KnowledgeFetch, url: string, limit: number, headers?: Record<string, string>) {
  const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (response.status === 304 || response.status === 404 || response.status >= 400) return { status: response.status, body: Buffer.alloc(0), etag: null as string | null };
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > limit) throw new Error('The response is larger than the allowed size.');
  return { status: response.status, body, etag: response.headers.get('etag') };
}

/** Pull the wiki into `cacheDir`. Never throws: failures become a status and the cache is left intact. */
export async function pullKnowledgeWiki(options: { cacheDir: string; baseUrl?: string; fetchImpl?: KnowledgeFetch }): Promise<KnowledgePullResult> {
  const baseUrl = (options.baseUrl ?? KNOWLEDGE_WIKI_DEFAULT_BASE).replace(/\/+$/, '');
  let parsedBase: URL;
  try { parsedBase = new URL(baseUrl); } catch { return { status: 'rejected', reason: 'The wiki address is not a valid URL.', pages: 0, fetched: 0, dropped: [] }; }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsedBase.hostname);
  if (parsedBase.protocol !== 'https:' && !(parsedBase.protocol === 'http:' && loopback)) {
    return { status: 'rejected', reason: 'The wiki address must use https.', pages: 0, fetched: 0, dropped: [] };
  }
  if (parsedBase.username || parsedBase.password) return { status: 'rejected', reason: 'The wiki address must not contain credentials.', pages: 0, fetched: 0, dropped: [] };
  const fetchImpl = options.fetchImpl ?? ((globalThis as unknown as { fetch: KnowledgeFetch }).fetch);
  const state = readJson<CacheState>(statePath(options.cacheDir)) ?? { hashes: {} };
  const cachedManifest = readJson<KnowledgeManifest>(manifestPath(options.cacheDir));
  try {
    const first = await getBytes(fetchImpl, `${baseUrl}/index.json`, KNOWLEDGE_MAX_MANIFEST_BYTES, state.etag && cachedManifest ? { 'If-None-Match': state.etag } : undefined);
    if (first.status === 304 && cachedManifest) {
      return { status: 'unchanged', pages: cachedManifest.pages.length, fetched: 0, dropped: [], manifestGeneratedAt: state.manifestGeneratedAt };
    }
    if (first.status === 404) return { status: 'not-published', reason: 'The knowledge wiki has not been published yet.', pages: cachedManifest?.pages.length ?? 0, fetched: 0, dropped: [] };
    if (first.status >= 400) return { status: 'offline', reason: `The wiki answered ${first.status}.`, pages: cachedManifest?.pages.length ?? 0, fetched: 0, dropped: [] };
    const parsed = parseKnowledgeManifest(first.body.toString('utf8'));
    if (parsed.ok === false) return { status: 'rejected', reason: parsed.reason, pages: cachedManifest?.pages.length ?? 0, fetched: 0, dropped: [] };
    const manifest = parsed.manifest;
    const dropped: string[] = [];
    let fetched = 0;
    const accepted: Record<string, string> = { ...state.hashes };
    for (const entry of pagesToFetch(manifest, state.hashes)) {
      try {
        const page = await getBytes(fetchImpl, `${baseUrl}/${entry.path}`, KNOWLEDGE_MAX_PAGE_BYTES);
        if (page.status !== 200) { dropped.push(entry.id); continue; }
        const verdict = verifyKnowledgePage(entry, page.body);
        if (!verdict.ok) { dropped.push(entry.id); continue; }
        atomicWriteFile(pagePath(options.cacheDir, entry.path), page.body);
        accepted[entry.id] = entry.sha256;
        fetched++;
      } catch { dropped.push(entry.id); }
    }
    // Keep only pages that are both listed and verified; a dropped page is simply absent until the next pull.
    const serving = { ...manifest, pages: manifest.pages.filter(entry => accepted[entry.id] === entry.sha256) };
    atomicWriteFile(manifestPath(options.cacheDir), JSON.stringify(serving));
    atomicWriteFile(statePath(options.cacheDir), JSON.stringify({ etag: dropped.length ? undefined : first.etag ?? undefined, hashes: accepted, manifestGeneratedAt: manifest.generatedAt } satisfies CacheState));
    return { status: 'updated', pages: serving.pages.length, fetched, dropped, manifestGeneratedAt: manifest.generatedAt };
  } catch (error) {
    return { status: 'offline', reason: error instanceof Error ? error.message : String(error), pages: cachedManifest?.pages.length ?? 0, fetched: 0, dropped: [] };
  }
}

export interface KnowledgeCacheView { manifest: KnowledgeManifest | null; manifestGeneratedAt?: string; readPage(id: string): string | null }

/** Offline read of the cache; re-verifies each page against the cached manifest before returning it. */
export function readKnowledgeCache(cacheDir: string): KnowledgeCacheView {
  const manifest = readJson<KnowledgeManifest>(manifestPath(cacheDir)) ?? null;
  const parsed = manifest ? parseKnowledgeManifest(JSON.stringify(manifest)) : null;
  const valid = parsed && parsed.ok ? parsed.manifest : null;
  return {
    manifest: valid,
    manifestGeneratedAt: readJson<CacheState>(statePath(cacheDir))?.manifestGeneratedAt,
    readPage(id: string): string | null {
      const entry = valid?.pages.find(page => page.id === id);
      if (!entry) return null;
      try {
        const body = fs.readFileSync(pagePath(cacheDir, entry.path));
        return verifyKnowledgePage(entry, body).ok ? body.toString('utf8') : null;
      } catch { return null; }
    },
  };
}
