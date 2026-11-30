/**
 * x4knowledge-pull: pull the published Forge knowledge wiki into the local cache (read-only; no credentials).
 *   npm run knowledge:pull -- [--cache <dir>] [--base <https url>] [--list] [--show <page id>]
 * Offline or unpublished: the last good cache is kept and listed.
 */
import { parseArgs } from 'node:util';
import { dataPath } from '../src/lib/dataDir';
import { pullKnowledgeWiki, readKnowledgeCache } from '../src/lib/knowledgeWikiClient';

const { values } = parseArgs({ options: { cache: { type: 'string' }, base: { type: 'string' }, list: { type: 'boolean' }, show: { type: 'string' }, selftest: { type: 'boolean' } } });
const cacheDir = values.cache ?? dataPath('knowledge-wiki');
const result = await pullKnowledgeWiki({ cacheDir, baseUrl: values.base });
console.log(`knowledge wiki: ${result.status}${result.reason ? ` (${result.reason})` : ''}; pages=${result.pages} fetched=${result.fetched} dropped=${result.dropped.length}`);
const view = readKnowledgeCache(cacheDir);
if (values.list) for (const page of view.manifest?.pages ?? []) console.log(`${page.tier}\t${page.category}\t${page.id}\t${page.title}`);
if (values.show) console.log(view.readPage(values.show) ?? `no verified page "${values.show}" in the cache`);
