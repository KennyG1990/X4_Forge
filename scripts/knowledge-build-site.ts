/**
 * knowledge-build-site: build the published wiki files from docs/knowledge/ (used by the mirror workflow).
 *   npm run knowledge:build -- --out <dir> [--src docs/knowledge]
 * Env KNOWLEDGE_DENY_TERMS=a,b refuses pages containing private terms kept out of the repository. Exit 1 on any refusal.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildKnowledgeSite, parseKnowledgeSource } from '../shared/knowledgeSite';

const { values } = parseArgs({ options: { src: { type: 'string' }, out: { type: 'string' } } });
if (!values.out) { console.error('usage: knowledge:build -- --out <dir> [--src docs/knowledge]'); process.exit(2); }
const src = path.resolve(values.src ?? 'docs/knowledge');
const out = path.resolve(values.out);
try {
  const sources = fs.readdirSync(src).filter(name => /\.md$/.test(name) && name !== 'README.md')
    .sort().map(name => parseKnowledgeSource(name, fs.readFileSync(path.join(src, name), 'utf8')));
  const denyTerms = (process.env.KNOWLEDGE_DENY_TERMS || '').split(',').map(t => t.trim()).filter(Boolean);
  const files = buildKnowledgeSite(sources, { denyTerms });
  fs.mkdirSync(out, { recursive: true });
  for (const file of files) fs.writeFileSync(path.join(out, file.path), file.content);
  console.log(`built ${sources.length} pages (+ Home, _Sidebar, index.json) into ${out}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
