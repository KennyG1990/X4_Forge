// Read side of the Forge knowledge wiki: hash-verified, offline-cached, read-only, no credentials.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pullKnowledgeWiki, readKnowledgeCache } from '../src/lib/knowledgeWikiClient';
import { KNOWLEDGE_MAX_PAGE_BYTES, KNOWLEDGE_WIKI_SCHEMA, parseKnowledgeManifest, sha256Hex } from '../shared/knowledgeWiki';

type Page = { id: string; title: string; path: string; body: string; category?: string; tier?: string };
const entry = (p: Page, bytes = Buffer.byteLength(p.body)) => ({ id: p.id, title: p.title, category: p.category ?? 'mdscript', tier: p.tier ?? 'valid', path: p.path, sha256: sha256Hex(p.body), bytes, updatedAt: '2026-11-30T00:00:00Z' });

let pages: Page[] = [];
let manifestOverride: string | null = null;
let tamper: Record<string, string> = {};
let indexStatus = 200;
const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
const requests: string[] = [];
const manifestText = () => manifestOverride ?? JSON.stringify({ schema: KNOWLEDGE_WIKI_SCHEMA, generatedAt: '2026-11-30T00:00:00Z', pages: pages.map(p => entry(p)) });

const server = http.createServer((req, res) => {
  seenHeaders.push(req.headers);
  requests.push(req.url || '');
  if (req.url === '/index.json') {
    if (indexStatus !== 200) { res.statusCode = indexStatus; return res.end(); }
    const body = manifestText();
    const etag = `"${sha256Hex(body).slice(0, 16)}"`;
    if (req.headers['if-none-match'] === etag) { res.statusCode = 304; return res.end(); }
    res.setHeader('ETag', etag);
    return res.end(body);
  }
  const page = pages.find(p => `/${p.path}` === req.url);
  if (!page) { res.statusCode = 404; return res.end(); }
  res.end(tamper[page.id] ?? page.body);
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-kw-'));

try {
  pages = [
    { id: 'md-order-dispatch', title: 'Dispatch an order', path: 'md-order-dispatch.md', body: '# Dispatch\n```xml\n<do_all/>\n```\n' },
    { id: 'lua-guarded-loop', title: 'Guarded loop', path: 'lua-guarded-loop.md', body: '# Loop\n', category: 'luaui' },
  ];
  const first = await pullKnowledgeWiki({ cacheDir: cache, baseUrl: base });
  assert.equal(first.status, 'updated'); assert.equal(first.pages, 2); assert.equal(first.fetched, 2);
  const view = readKnowledgeCache(cache);
  assert.equal(view.manifest?.pages.length, 2);
  assert.ok(view.readPage('md-order-dispatch')?.includes('<do_all/>'));
  assert.equal(view.readPage('unknown'), null);

  const second = await pullKnowledgeWiki({ cacheDir: cache, baseUrl: base });
  assert.equal(second.status, 'unchanged', 'an unchanged manifest costs one conditional request');

  pages[1] = { ...pages[1], body: '# Loop v2\n' };
  requests.length = 0;
  const third = await pullKnowledgeWiki({ cacheDir: cache, baseUrl: base });
  assert.equal(third.status, 'updated'); assert.equal(third.fetched, 1, 'only the changed page is fetched');
  assert.deepEqual(requests.filter(u => u !== '/index.json'), ['/lua-guarded-loop.md']);
  assert.ok(readKnowledgeCache(cache).readPage('lua-guarded-loop')?.includes('v2'));

  // A page whose bytes do not match the manifest hash is dropped and never served.
  pages.push({ id: 'md-new', title: 'New', path: 'md-new.md', body: '# new\n' });
  tamper = { 'md-new': '# evil\n' };
  const tampered = await pullKnowledgeWiki({ cacheDir: cache, baseUrl: base });
  assert.deepEqual(tampered.dropped, ['md-new']);
  assert.equal(readKnowledgeCache(cache).readPage('md-new'), null);
  assert.ok(readKnowledgeCache(cache).readPage('md-order-dispatch'), 'good pages keep being served');
  tamper = {};
  const healed = await pullKnowledgeWiki({ cacheDir: cache, baseUrl: base });
  assert.equal(healed.fetched, 1, 'a dropped page is retried on the next pull');
  assert.ok(readKnowledgeCache(cache).readPage('md-new')?.includes('new'));

  // A cache file that changed on disk after verification is not served.
  fs.writeFileSync(path.join(cache, 'pages', 'md-new.md'), '# changed on disk\n');
  assert.equal(readKnowledgeCache(cache).readPage('md-new'), null, 'cached pages are re-verified at read time');

  // Bad manifests are rejected whole and the cache is kept.
  for (const bad of [
    JSON.stringify({ schema: KNOWLEDGE_WIKI_SCHEMA, generatedAt: 'x', pages: [{ ...entry(pages[0]), path: '../escape.md' }] }),
    JSON.stringify({ schema: 'other', generatedAt: 'x', pages: [] }),
    JSON.stringify({ schema: KNOWLEDGE_WIKI_SCHEMA, generatedAt: 'x', pages: [{ ...entry(pages[0]), category: 'weird' }] }),
    JSON.stringify({ schema: KNOWLEDGE_WIKI_SCHEMA, generatedAt: 'x', pages: [entry(pages[0], KNOWLEDGE_MAX_PAGE_BYTES + 1)] }),
    '{not json',
  ]) {
    assert.equal(parseKnowledgeManifest(bad).ok, false, bad.slice(0, 60));
    manifestOverride = bad;
    const rejected = await pullKnowledgeWiki({ cacheDir: cache, baseUrl: base });
    assert.equal(rejected.status, 'rejected');
    assert.ok(readKnowledgeCache(cache).manifest, 'the last good cache is kept');
  }
  manifestOverride = null;

  indexStatus = 404;
  assert.equal((await pullKnowledgeWiki({ cacheDir: cache, baseUrl: base })).status, 'not-published');
  indexStatus = 200;

  // No credential is ever sent.
  assert.ok(seenHeaders.every(h => !('authorization' in h) && !('cookie' in h)), 'no Authorization or Cookie header');
  assert.equal((await pullKnowledgeWiki({ cacheDir: cache, baseUrl: 'https://user:secret@example.com/x' })).status, 'rejected');
  assert.equal((await pullKnowledgeWiki({ cacheDir: cache, baseUrl: 'http://example.com/x' })).status, 'rejected', 'plain http is refused off loopback');

  // Offline: the server is gone, the cache still renders.
  await new Promise<void>(resolve => server.close(() => resolve()));
  const offline = await pullKnowledgeWiki({ cacheDir: cache, baseUrl: base });
  assert.equal(offline.status, 'offline');
  assert.ok(readKnowledgeCache(cache).readPage('md-order-dispatch'));
  console.log('knowledge-wiki selftest: ok');
} finally {
  server.close();
  fs.rmSync(cache, { recursive: true, force: true });
}
