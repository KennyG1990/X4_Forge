/**
 * knowledge-gate: verify one "Knowledge candidate" issue. Never runs the submitted code.
 *   Env: ISSUE_BODY, ISSUE_AUTHOR, [PRIOR_JSON=<file with prior verified issues>], [KNOWLEDGE_DENY_TERMS=a,b]
 *   npm run knowledge:gate -- --out result.json      writes { status, labels, comment, page? }
 *   npm run knowledge:gate -- --selftest
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { evaluateIntake, parseIntakeIssue, renderVerdictComment, runKnowledgeIntakeSelftest, snippetHash, type PriorVerified } from '../shared/knowledgeIntake';
import { parseKnowledgeSource } from '../shared/knowledgeSite';
import type { KnowledgeTier } from '../shared/knowledgeWiki';

const { values } = parseArgs({ options: { out: { type: 'string' }, selftest: { type: 'boolean' }, src: { type: 'string' } } });
if (values.selftest) {
  const result = runKnowledgeIntakeSelftest();
  for (const check of result.checks.filter(c => !c.pass)) console.error(`FAIL ${check.name}`, JSON.stringify(check.detail)?.slice(0, 300));
  console.log(`knowledge-intake selftest: ${result.checks.filter(c => c.pass).length}/${result.checks.length}`);
  process.exit(result.pass ? 0 : 1);
}
if (!values.out) { console.error('usage: knowledge:gate -- --out result.json | --selftest'); process.exit(2); }

const src = path.resolve(values.src ?? 'docs/knowledge');
const existing = fs.readdirSync(src).filter(n => /\.md$/.test(n) && n !== 'README.md').map(name => {
  const page = parseKnowledgeSource(name, fs.readFileSync(path.join(src, name), 'utf8'));
  const code = /```[a-z]*\n([\s\S]*?)\n```/.exec(page.body)?.[1] ?? '';
  return { id: page.id, title: page.title, snippetHash: snippetHash(code) };
});
let priorVerified: PriorVerified[] = [];
if (process.env.PRIOR_JSON && fs.existsSync(process.env.PRIOR_JSON)) {
  const rows = JSON.parse(fs.readFileSync(process.env.PRIOR_JSON, 'utf8')) as Array<{ author?: { login?: string }; body?: string }>;
  priorVerified = rows.flatMap(row => {
    const fields = parseIntakeIssue(row.body ?? '');
    const tier = ({ valid: 'valid', 'game-proven': 'game-proven', 'performance-measured': 'perf-measured' } as Record<string, KnowledgeTier>)[fields.tier.toLowerCase()];
    return tier && row.author?.login ? [{ author: row.author.login, snippetHash: snippetHash(fields.snippet), tier }] : [];
  });
}
const verdict = evaluateIntake(parseIntakeIssue(process.env.ISSUE_BODY ?? ''), {
  author: process.env.ISSUE_AUTHOR ?? 'unknown',
  today: new Date().toISOString().slice(0, 10),
  existing, priorVerified,
  denyTerms: (process.env.KNOWLEDGE_DENY_TERMS || '').split(',').map(t => t.trim()).filter(Boolean),
});
const labels = verdict.status === 'rejected' ? ['knowledge-rejected'] : ['knowledge-verified'];
fs.writeFileSync(values.out, JSON.stringify({ status: verdict.status, labels, comment: renderVerdictComment(verdict), page: verdict.page, replacement: verdict.replacement }, null, 2));
console.log(`gate verdict: ${verdict.status}${verdict.grantedTier ? ` (${verdict.grantedTier})` : ''}`);
