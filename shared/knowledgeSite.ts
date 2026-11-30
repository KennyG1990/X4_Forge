/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * knowledgeSite.ts: turn the reviewed sources in `docs/knowledge/` into the published wiki files
 * (`<id>.md`, `Home.md`, `_Sidebar.md`, `index.json`). Pure; the mirror workflow writes the result to the wiki.
 *
 * A source page is Markdown with a small front-matter block of `key: value` lines between `---` fences:
 *   id, title, category, tier, license (must be CC0-1.0), validated (YYYY-MM-DD), origin
 * The build REFUSES (throws) when a source leaks a path, key, tracker reference or a term on the maintainer's deny list.
 */
import {
  KNOWLEDGE_CATEGORIES,
  KNOWLEDGE_MAX_PAGES,
  KNOWLEDGE_MAX_PAGE_BYTES,
  KNOWLEDGE_TIERS,
  KNOWLEDGE_WIKI_SCHEMA,
  sha256Hex,
  type KnowledgeCategory,
  type KnowledgeManifest,
  type KnowledgeTier,
} from './knowledgeWiki';
import { evidenceTextLeaks } from './evidencePack';

export interface KnowledgeSource {
  id: string;
  title: string;
  category: KnowledgeCategory;
  tier: KnowledgeTier;
  license: 'CC0-1.0';
  validated: string;
  origin: string;
  body: string;
}
export interface SiteFile { path: string; content: string }

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Tracker references and similar internal markers never belong on a public page. */
const INTERNAL_MARKERS = /(?:^|[^&\w/])#\d{1,5}\b|\bFF-\d+\b|\bB\d{2,3}\b-\w+/;

export function parseKnowledgeSource(fileName: string, text: string): KnowledgeSource {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text.replace(/\r\n/g, '\n'));
  if (!match) throw new Error(`${fileName}: missing front matter.`);
  const fields: Record<string, string> = {};
  for (const line of match[1].split('\n')) {
    const kv = /^([a-z]+):\s*(.*)$/.exec(line.trim());
    if (!kv) throw new Error(`${fileName}: unreadable front matter line "${line.slice(0, 40)}".`);
    fields[kv[1]] = kv[2].trim();
  }
  const fail = (why: string) => { throw new Error(`${fileName}: ${why}`); };
  if (!ID.test(fields.id ?? '')) fail('id must be lower-case letters, digits and hyphens.');
  if (`${fields.id}.md` !== fileName) fail('the file name must equal the id plus .md.');
  if (!fields.title || fields.title.length > 160) fail('a title of 1 to 160 characters is required.');
  if (!KNOWLEDGE_CATEGORIES.includes(fields.category as KnowledgeCategory)) fail(`category must be one of ${KNOWLEDGE_CATEGORIES.join(', ')}.`);
  if (!KNOWLEDGE_TIERS.includes(fields.tier as KnowledgeTier)) fail(`tier must be one of ${KNOWLEDGE_TIERS.join(', ')}.`);
  if (fields.license !== 'CC0-1.0') fail('license must be CC0-1.0.');
  if (!DATE.test(fields.validated ?? '')) fail('validated must be YYYY-MM-DD.');
  if (!fields.origin) fail('origin is required (for example forge-seed or community).');
  if (!match[2].trim()) fail('the page body is empty.');
  return {
    id: fields.id, title: fields.title, category: fields.category as KnowledgeCategory, tier: fields.tier as KnowledgeTier,
    license: 'CC0-1.0', validated: fields.validated, origin: fields.origin, body: match[2].trim(),
  };
}

export function findKnowledgeLeaks(source: KnowledgeSource, denyTerms: readonly string[] = []): string[] {
  const text = `${source.title}\n${source.body}`;
  const problems: string[] = [];
  if (evidenceTextLeaks(text)) problems.push('a path, key or token');
  if (INTERNAL_MARKERS.test(text)) problems.push('an internal tracker reference');
  for (const term of denyTerms) {
    const t = term.trim();
    if (t.length >= 3 && text.toLowerCase().includes(t.toLowerCase())) problems.push('a term on the deny list');
  }
  return problems;
}

const CATEGORY_LABEL: Record<KnowledgeCategory, string> = {
  mdscript: 'Mission Director', aiscript: 'AI scripts', xmlpatch: 'XML patches', luaui: 'Lua and UI', wares: 'Wares', jobs: 'Jobs', reference: 'Reference',
};
const TIER_LABEL: Record<KnowledgeTier, string> = { valid: 'valid (static checks)', 'game-proven': 'game-proven', 'perf-measured': 'performance-measured' };

export function renderPage(source: KnowledgeSource): string {
  return [
    `# ${source.title}`,
    '',
    `| | |`,
    `|---|---|`,
    `| Proof tier | ${TIER_LABEL[source.tier]} |`,
    `| Category | ${CATEGORY_LABEL[source.category]} |`,
    `| Last validated | ${source.validated} |`,
    `| License | CC0 1.0 (public domain dedication) |`,
    '',
    source.body,
    '',
    '---',
    '_Published by the Forge knowledge workflow. Do not edit this page by hand: changes come from reviewed pull requests to `docs/knowledge/`._',
    '',
  ].join('\n');
}

function renderIndexLists(sources: readonly KnowledgeSource[], heading: string): string[] {
  const lines: string[] = [];
  for (const category of KNOWLEDGE_CATEGORIES) {
    const items = sources.filter(s => s.category === category).sort((a, b) => a.title.localeCompare(b.title));
    if (!items.length) continue;
    lines.push(`${heading} ${CATEGORY_LABEL[category]}`, '');
    for (const item of items) lines.push(`- [${item.title}](${item.id}) (${item.tier})`);
    lines.push('');
  }
  return lines;
}

export function buildKnowledgeSite(sources: readonly KnowledgeSource[], options: { denyTerms?: readonly string[]; generatedAt?: string } = {}): SiteFile[] {
  if (sources.length > KNOWLEDGE_MAX_PAGES) throw new Error('Too many knowledge pages.');
  const ids = new Set<string>();
  for (const source of sources) {
    if (ids.has(source.id)) throw new Error(`Duplicate id ${source.id}.`);
    ids.add(source.id);
    const leaks = findKnowledgeLeaks(source, options.denyTerms);
    if (leaks.length) throw new Error(`${source.id}: refused, the page contains ${leaks.join(' and ')}.`);
  }
  const sorted = [...sources].sort((a, b) => a.id.localeCompare(b.id));
  const files: SiteFile[] = [];
  const entries = sorted.map(source => {
    const content = renderPage(source);
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > KNOWLEDGE_MAX_PAGE_BYTES) throw new Error(`${source.id}: the rendered page is larger than ${KNOWLEDGE_MAX_PAGE_BYTES} bytes.`);
    files.push({ path: `${source.id}.md`, content });
    return { id: source.id, title: source.title, category: source.category, tier: source.tier, path: `${source.id}.md`, sha256: sha256Hex(content), bytes, updatedAt: `${source.validated}T00:00:00Z` };
  });
  files.push({
    path: 'Home.md',
    content: [
      '# Forge knowledge wiki', '',
      'Proven Mission Director, AI script and Lua methods, with the evidence level of each. Every page is public domain (CC0 1.0).', '',
      'Pages are published by a workflow from reviewed pull requests; they are not edited by hand. Installed X4 Forge copies read this wiki automatically and show it in their Wiki page.', '',
      'Proof tiers: **valid** (passes the Forge static checks), **game-proven** (also confirmed in a running X4 by independent submissions), **performance-measured** (also shown strictly better by before/after measurements).', '',
      ...renderIndexLists(sorted, '##'),
      '---', '_To contribute a proven snippet, open a "Knowledge candidate" issue in the X4_Forge repository (opt-in; your own code only; CC0)._', '',
    ].join('\n'),
  });
  files.push({ path: '_Sidebar.md', content: ['**[Home](Home)**', '', ...renderIndexLists(sorted, '###')].join('\n') });
  const manifest: KnowledgeManifest = { schema: KNOWLEDGE_WIKI_SCHEMA, generatedAt: options.generatedAt ?? `${sorted.map(s => s.validated).sort().pop() ?? '1970-01-01'}T00:00:00Z`, pages: entries };
  files.push({ path: 'index.json', content: `${JSON.stringify(manifest, null, 2)}\n` });
  return files;
}
