// docs/knowledge sources -> published wiki files: format, leak refusal, manifest integrity, snippet well-formedness.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildKnowledgeSite, findKnowledgeLeaks, parseKnowledgeSource } from '../shared/knowledgeSite';
import { parseKnowledgeManifest, sha256Hex } from '../shared/knowledgeWiki';
import { checkXmlWellformed } from '../src/lib/xmlWellformed';

const dir = path.resolve('docs', 'knowledge');
const names = fs.readdirSync(dir).filter(n => /\.md$/.test(n) && n !== 'README.md').sort();
const sources = names.map(n => parseKnowledgeSource(n, fs.readFileSync(path.join(dir, n), 'utf8')));
assert.equal(sources.length, 14, 'the approved seed batch is 4 + 5 patterns/snippets, 2 guides and 3 recipes');
assert.ok(sources.every(s => s.tier === 'valid' && s.license === 'CC0-1.0'), 'seed pages are valid-tier CC0');
assert.ok(fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8').includes('CC0 1.0'), 'a CC0 licence file ships with the sources');

const files = buildKnowledgeSite(sources);
const byPath = new Map(files.map(f => [f.path, f.content]));
const manifest = parseKnowledgeManifest(byPath.get('index.json')!);
if (manifest.ok === false) throw new Error(manifest.reason);
assert.equal(manifest.manifest.pages.length, 14);
for (const page of manifest.manifest.pages) {
  const content = byPath.get(page.path)!;
  assert.equal(sha256Hex(content), page.sha256, `${page.id} hash matches the published bytes`);
  assert.equal(Buffer.byteLength(content), page.bytes);
}
const home = byPath.get('Home.md')!;
const sidebar = byPath.get('_Sidebar.md')!;
for (const s of sources) { assert.ok(home.includes(`](${s.id})`), `Home links ${s.id}`); assert.ok(sidebar.includes(`](${s.id})`), `sidebar links ${s.id}`); }
assert.ok(home.includes('CC0') && /not edited by hand/.test(home));
assert.equal(buildKnowledgeSite(sources)[0].content, buildKnowledgeSite(sources)[0].content);
assert.equal(byPath.get('index.json'), buildKnowledgeSite(sources).find(f => f.path === 'index.json')!.content, 'the build is deterministic');

// Every XML snippet in the seed pages is well-formed.
for (const s of sources) {
  for (const m of s.body.matchAll(/```xml\n([\s\S]*?)\n```/g)) {
    const result = checkXmlWellformed(m[1].replace(/\$\$SCRIPTNAME\$\$/g, 'Demo'));
    assert.ok(result.ok, `${s.id}: snippet is not well-formed XML`);
  }
}

// Refusals.
const base = sources[0];
const withBody = (body: string) => ({ ...base, body });
assert.ok(findKnowledgeLeaks(withBody('see C:\\Users\\Someone\\mod\\file.xml')).length, 'a user path is refused');
assert.ok(findKnowledgeLeaks(withBody(`key x4fk_${'a'.repeat(40)}`)).length, 'a Forge key is refused');
assert.ok(findKnowledgeLeaks(withBody('fixed in #123')).length, 'an internal tracker reference is refused');
assert.ok(findKnowledgeLeaks(withBody('uses PrivateThing here'), ['privatething']).length, 'a deny-list term is refused');
assert.equal(findKnowledgeLeaks(withBody('plain safe text')).length, 0);
assert.throws(() => buildKnowledgeSite([withBody('fixed in #123')]), /refused/);
assert.throws(() => buildKnowledgeSite([base, base]), /Duplicate id/);
const raw = fs.readFileSync(path.join(dir, names[0]), 'utf8');
assert.throws(() => parseKnowledgeSource(names[0], raw.replace('license: CC0-1.0', 'license: MIT')), /CC0/);
assert.throws(() => parseKnowledgeSource('other.md', raw), /file name must equal the id/);
assert.throws(() => parseKnowledgeSource(names[0], raw.replace('tier: valid', 'tier: best')), /tier must be/);
assert.throws(() => parseKnowledgeSource(names[0], raw.replace(/^---\n/, '')), /front matter/);
console.log('knowledge-site selftest: ok');
