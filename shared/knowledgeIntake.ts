/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * knowledgeIntake.ts: the verification gate for "Knowledge candidate" issues (docs/KNOWLEDGE-WIKI.md section 6).
 * Pure. It never executes the submitted code: it parses the issue form, bounds and scans the text, checks the snippet
 * statically (XML well-formedness or Lua syntax, portability), and decides which proof tier it can grant.
 *
 * Honesty: the gate cannot run X4 and has no game corpus, so `valid` here means "well-formed, portable, no leaks, complete
 * evidence". Semantic validation against the schemas is part of the maintainer's review of the pull request. A higher tier
 * is granted only when a different author independently submitted the same snippet at that tier (quorum of two).
 */
import { parse as parseLua } from 'luaparse';
import { DOMParser } from '@xmldom/xmldom';
import { evidenceTextLeaks } from './evidencePack';
import { findKnowledgeLeaks, parseKnowledgeSource, type KnowledgeSource } from './knowledgeSite';
import { sha256Hex, type KnowledgeCategory, type KnowledgeTier } from './knowledgeWiki';

export const INTAKE_MAX_SNIPPET = 32 * 1024;
export const INTAKE_MAX_FIELD = 8 * 1024;

export interface IntakeFields {
  category: string; tier: string; intent: string; snippet: string; antiPattern: string; rationale: string;
  validation: string; game: string; metrics: string; confirmationsAllChecked: boolean;
}
export interface PriorVerified { author: string; snippetHash: string; tier: KnowledgeTier }
export interface IntakeContext {
  author: string;
  today: string;
  existing: ReadonlyArray<{ id: string; title: string; snippetHash: string }>;
  priorVerified: readonly PriorVerified[];
  denyTerms?: readonly string[];
}
export type IntakeStatus = 'accepted' | 'needs-quorum' | 'rejected';
export interface IntakeVerdict {
  status: IntakeStatus;
  grantedTier: KnowledgeTier | null;
  reasons: string[];
  notes: string[];
  replacement: boolean;
  snippetHash: string;
  page?: { id: string; fileName: string; text: string };
}

const CATEGORY_BY_LABEL: Record<string, KnowledgeCategory> = {
  'mission director': 'mdscript', 'ai scripts': 'aiscript', 'xml patches': 'xmlpatch', 'lua and ui': 'luaui', wares: 'wares', jobs: 'jobs', reference: 'reference',
};
const TIER_BY_LABEL: Record<string, KnowledgeTier> = { valid: 'valid', 'game-proven': 'game-proven', 'performance-measured': 'perf-measured' };
const ID_PREFIX: Record<KnowledgeCategory, string> = { mdscript: 'md', aiscript: 'ai', xmlpatch: 'xp', luaui: 'lua', wares: 'wr', jobs: 'jb', reference: 'ref' };
const TIER_RANK: Record<KnowledgeTier, number> = { valid: 0, 'game-proven': 1, 'perf-measured': 2 };

const FIELD_LABELS: Record<keyof Omit<IntakeFields, 'confirmationsAllChecked'>, string> = {
  category: 'Category', tier: 'Proof tier you are claiming', intent: 'What does it do (one line)', snippet: 'Snippet',
  antiPattern: 'Anti-pattern (what to avoid instead, optional)', rationale: 'Why it works, in plain words', validation: 'Validation result',
  game: 'Game evidence (game-proven and performance-measured only)', metrics: 'Before and after measurements (performance-measured only)',
};

/** Issue forms render `### Label` followed by the value; "_No response_" marks an empty optional field. */
export function parseIntakeIssue(body: string): IntakeFields {
  const sections = new Map<string, string>();
  const text = body.replace(/\r\n/g, '\n');
  const parts = text.split(/^### /m).slice(1);
  for (const part of parts) {
    const nl = part.indexOf('\n');
    const label = (nl < 0 ? part : part.slice(0, nl)).trim();
    const value = (nl < 0 ? '' : part.slice(nl + 1)).trim();
    sections.set(label, value === '_No response_' ? '' : value);
  }
  const get = (key: keyof typeof FIELD_LABELS) => sections.get(FIELD_LABELS[key]) ?? '';
  const confirmations = sections.get('Confirmations') ?? '';
  const boxes = confirmations.split('\n').filter(l => /^- \[[ xX]\]/.test(l.trim()));
  return {
    category: get('category'), tier: get('tier'), intent: get('intent'), snippet: get('snippet'), antiPattern: get('antiPattern'),
    rationale: get('rationale'), validation: get('validation'), game: get('game'), metrics: get('metrics'),
    confirmationsAllChecked: boxes.length >= 3 && boxes.every(l => /^- \[[xX]\]/.test(l.trim())),
  };
}

export function snippetHash(snippet: string): string {
  return sha256Hex(snippet.replace(/\s+/g, ' ').trim());
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '') || 'snippet';

function checkSnippet(category: KnowledgeCategory, snippet: string): string | null {
  const demo = snippet.replace(/\$\$[A-Z_]+\$\$/g, 'Demo');
  if (category === 'luaui') {
    try { parseLua(demo, { luaVersion: '5.1' }); return null; } catch (e) { return `The Lua snippet does not parse: ${(e as Error).message.slice(0, 120)}`; }
  }
  if (category === 'reference') return null;
  let doc: Document;
  try {
    doc = new DOMParser({ onError: (level: string, message: string) => { if (level !== 'warning') throw new Error(String(message).split(/\r?\n/)[0]); } }).parseFromString(demo, 'text/xml') as unknown as Document;
  } catch (error) {
    return `The XML snippet is not well-formed: ${(error as Error).message.slice(0, 120)}`;
  }
  const root = doc?.documentElement?.nodeName;
  if (!root) return 'The XML snippet has no root element.';
  const expected: Partial<Record<KnowledgeCategory, string[]>> = { mdscript: ['mdscript', 'cue', 'cues', 'actions'], aiscript: ['aiscript', 'actions', 'attention'], xmlpatch: ['diff'] };
  const allowed = expected[category];
  if (allowed && !allowed.includes(root)) return `The snippet root <${root}> does not fit the category (${allowed.join(', ')}).`;
  return null;
}

function parseMetrics(text: string): { before: number[]; after: number[] } | null {
  const grab = (word: string) => {
    const m = new RegExp(`${word}:\\s*pitfalls=(\\d+)\\s+timers=(\\d+)\\s+runtimeMs=(\\d+(?:\\.\\d+)?)`, 'i').exec(text);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const before = grab('before'); const after = grab('after');
  return before && after ? { before, after } : null;
}

export function evaluateIntake(fields: IntakeFields, ctx: IntakeContext): IntakeVerdict {
  const reasons: string[] = [];
  const notes: string[] = [];
  const hash = snippetHash(fields.snippet);
  const verdict = (status: IntakeStatus, grantedTier: KnowledgeTier | null, extra: Partial<IntakeVerdict> = {}): IntakeVerdict =>
    ({ status, grantedTier, reasons, notes, replacement: false, snippetHash: hash, ...extra });

  if (!fields.confirmationsAllChecked) reasons.push('All three confirmations must be ticked (own work under CC0, no private names or paths, public).');
  const category = CATEGORY_BY_LABEL[fields.category.toLowerCase()];
  const claimed = TIER_BY_LABEL[fields.tier.toLowerCase()];
  if (!category) reasons.push('Choose one of the listed categories.');
  if (!claimed) reasons.push('Choose one of the listed proof tiers.');
  if (!fields.intent.trim() || fields.intent.length > 160 || fields.intent.includes('\n')) reasons.push('The one-line description is required (up to 160 characters).');
  if (!fields.snippet.trim()) reasons.push('The snippet is empty.');
  if (fields.snippet.length > INTAKE_MAX_SNIPPET) reasons.push('The snippet is larger than 32 KiB.');
  for (const key of ['antiPattern', 'rationale', 'validation', 'game', 'metrics'] as const) {
    if (fields[key].length > INTAKE_MAX_FIELD) reasons.push(`The "${FIELD_LABELS[key]}" field is larger than 8 KiB.`);
  }
  if (!fields.rationale.trim()) reasons.push('The explanation is required.');
  if (!fields.validation.trim()) reasons.push('The validation result is required.');

  const allText = [fields.intent, fields.snippet, fields.antiPattern, fields.rationale, fields.validation, fields.game, fields.metrics].join('\n');
  const probe = { id: 'x', title: fields.intent, category: 'reference', tier: 'valid', license: 'CC0-1.0', validated: ctx.today, origin: 'community', body: allText } as KnowledgeSource;
  const leaks = findKnowledgeLeaks(probe, ctx.denyTerms);
  if (leaks.length) reasons.push(`The text contains ${leaks.join(' and ')}. Remove it and edit the issue.`);
  if (evidenceTextLeaks(allText)) reasons.push('The text contains a local path, key or token.');

  if (category && fields.snippet.trim() && !reasons.length) {
    const problem = checkSnippet(category, fields.snippet);
    if (problem) reasons.push(problem);
  }
  if (reasons.length || !category || !claimed) return verdict('rejected', null);

  // Evidence completeness for the claimed tier.
  if (claimed !== 'valid') {
    const session = /session\s*id\s*[:=]\s*\S+/i.test(fields.game);
    const clean = /log\s+clean[^\n]*:\s*yes/i.test(fields.game);
    if (!session || !clean) reasons.push('A game-proven claim needs "session id: <label>" and "debug log clean ...: yes" in the game evidence.');
  }
  if (claimed === 'perf-measured') {
    const metrics = parseMetrics(fields.metrics);
    if (!metrics) reasons.push('A performance claim needs "before: pitfalls=N timers=N runtimeMs=N" and the same for "after:".');
    else {
      const noRegression = metrics.after.every((v, i) => v <= metrics.before[i]);
      const strictly = metrics.after.some((v, i) => v < metrics.before[i]);
      if (!noRegression || !strictly) reasons.push('"After" must be no worse than "before" on every metric and strictly better on at least one.');
    }
  }
  if (reasons.length) {
    notes.push('The snippet itself passes the static checks, so it can still be offered at the valid tier: edit the claim and the evidence.');
    return verdict('rejected', null);
  }

  // Duplicates, replacements and quorum.
  const sameBytes = ctx.existing.find(e => e.snippetHash === hash);
  if (sameBytes) { reasons.push(`This snippet is already published as "${sameBytes.id}".`); return verdict('rejected', null); }
  const replaced = ctx.existing.find(e => slug(e.title) === slug(fields.intent));
  const independent = new Set(ctx.priorVerified.filter(p => p.snippetHash === hash && p.author !== ctx.author && TIER_RANK[p.tier] >= TIER_RANK[claimed]).map(p => p.author));
  let grant: KnowledgeTier = claimed;
  if (claimed !== 'valid' && independent.size < 1) {
    grant = 'valid';
    notes.push(`The ${claimed} tier needs one more independent author to submit the same snippet with matching evidence; it is staged at the valid tier until then.`);
  }
  if (replaced) {
    const proofs = new Set(ctx.priorVerified.filter(p => p.snippetHash === hash && p.author !== ctx.author).map(p => p.author));
    if (proofs.size < 1) {
      notes.push(`This would replace "${replaced.id}". A replacement needs two independent proofs (this and one more author) and the owner's approval of the pull request.`);
      return verdict('needs-quorum', null, { replacement: true });
    }
    notes.push(`Two independent proofs exist. A pull request replacing "${replaced.id}" is opened for the owner's approval.`);
  }

  const id = `${ID_PREFIX[category]}-${slug(fields.intent)}`;
  const finalId = replaced ? replaced.id : (ctx.existing.some(e => e.id === id) ? `${id}-${hash.slice(0, 6)}` : id);
  const fence = category === 'luaui' ? 'lua' : (category === 'reference' ? 'text' : 'xml');
  const text = [
    '---', `id: ${finalId}`, `title: ${fields.intent.trim()}`, `category: ${category}`, `tier: ${grant}`, 'license: CC0-1.0', `validated: ${ctx.today}`, 'origin: community', '---',
    '## Pattern', '', `\`\`\`${fence}`, fields.snippet.trim(), '```', '',
    ...(fields.antiPattern.trim() ? ['## Anti-pattern', '', fields.antiPattern.trim(), ''] : []),
    '## Why it works', '', fields.rationale.trim(), '',
  ].join('\n');
  return verdict('accepted', grant, { replacement: Boolean(replaced), page: { id: finalId, fileName: `${finalId}.md`, text } });
}

export function renderVerdictComment(v: IntakeVerdict): string {
  const head = v.status === 'accepted'
    ? `**Accepted at the \`${v.grantedTier}\` tier.** ${v.replacement ? 'A pull request replacing an existing page is opened for the owner.' : 'A pull request adding this page is opened for the owner to approve.'}`
    : v.status === 'needs-quorum' ? '**Staged: waiting for independent proof.**' : '**Not accepted yet.** Edit the issue to fix the points below; the check runs again on every edit.';
  return [
    '<!-- knowledge-gate -->',
    head, '',
    ...(v.reasons.length ? ['Points to fix:', ...v.reasons.map(r => `- ${r}`), ''] : []),
    ...(v.notes.length ? ['Notes:', ...v.notes.map(n => `- ${n}`), ''] : []),
    `Snippet fingerprint: \`${v.snippetHash.slice(0, 12)}\`. This check is static: it does not run your code or X4. A maintainer reviews the result before anything is published.`,
  ].join('\n');
}

export function runKnowledgeIntakeSelftest(): { pass: boolean; checks: Array<{ name: string; pass: boolean; detail?: unknown }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: unknown }> = [];
  const ok = (name: string, pass: boolean, detail?: unknown) => checks.push({ name, pass, detail });
  const form = (over: Partial<Record<string, string>> = {}, checked = true) => {
    const v = { category: 'Mission Director', tier: 'valid', intent: 'Count ships in a sector', snippet: '<cue name="Count"><actions><set_value name="$n" exact="1"/></actions></cue>', anti: '', why: 'Counts once, no polling.', validation: 'Forge validator: 0 errors, 0 warnings', game: '', metrics: '', ...over };
    const box = (t: string) => `- [${checked ? 'x' : ' '}] ${t}`;
    return [
      `### Category\n\n${v.category}`, `### Proof tier you are claiming\n\n${v.tier}`, `### What does it do (one line)\n\n${v.intent}`, `### Snippet\n\n${v.snippet}`,
      `### Anti-pattern (what to avoid instead, optional)\n\n${v.anti || '_No response_'}`, `### Why it works, in plain words\n\n${v.why}`, `### Validation result\n\n${v.validation}`,
      `### Game evidence (game-proven and performance-measured only)\n\n${v.game || '_No response_'}`, `### Before and after measurements (performance-measured only)\n\n${v.metrics || '_No response_'}`,
      `### Confirmations\n\n${box('own work CC0')}\n${box('no private names')}\n${box('public')}`,
    ].join('\n\n');
  };
  const ctx = (over: Partial<IntakeContext> = {}): IntakeContext => ({ author: 'alice', today: '2026-12-01', existing: [], priorVerified: [], ...over });
  const run = (body: string, c = ctx()) => evaluateIntake(parseIntakeIssue(body), c);

  const good = run(form());
  ok('a clean valid candidate is accepted and produces a CC0 page', good.status === 'accepted' && good.grantedTier === 'valid' && /license: CC0-1.0/.test(good.page!.text) && good.page!.id === 'md-count-ships-in-a-sector', good);
  ok('the generated page parses back as a valid source (also with a colon in the title)', (() => {
    const colon = run(form({ intent: 'Reminder: show a message' }));
    return Boolean(colon.page) && parseKnowledgeSource(colon.page!.fileName, colon.page!.text).title === 'Reminder: show a message'
      && parseKnowledgeSource(good.page!.fileName, good.page!.text).origin === 'community';
  })());
  ok('unticked confirmations are rejected', run(form({}, false)).status === 'rejected');
  ok('a path in the text is rejected', run(form({ why: 'I tested in C:\\Users\\Bob\\mods' })).status === 'rejected');
  ok('a key in the text is rejected', run(form({ validation: `x4fk_${'a'.repeat(40)}` })).status === 'rejected');
  ok('a tracker reference is rejected', run(form({ why: 'see #123' })).status === 'rejected');
  ok('a deny-list term is rejected', run(form({ why: 'from PrivateMod' }), ctx({ denyTerms: ['privatemod'] })).status === 'rejected');
  ok('broken XML is rejected', run(form({ snippet: '<cue><actions></cue>' })).reasons.join().includes('not well-formed'));
  ok('the wrong root for the category is rejected', run(form({ snippet: '<aiscript name="x"/>' })).reasons.join().includes('does not fit'));
  ok('Lua that parses is accepted and bad Lua is rejected',
    run(form({ category: 'Lua and UI', snippet: 'local a = 1\nreturn a' })).status === 'accepted' && run(form({ category: 'Lua and UI', snippet: 'local = =' })).status === 'rejected');
  ok('oversize snippet is rejected', run(form({ snippet: `<cue name="a">${'x'.repeat(40000)}</cue>` })).reasons.join().includes('32 KiB'));
  ok('a game-proven claim without evidence is rejected', run(form({ tier: 'game-proven' })).status === 'rejected');
  const proven = form({ tier: 'game-proven', game: 'session id: run-7\ndebug log clean for this snippet: yes' });
  const lone = run(proven);
  ok('a lone game-proven claim is staged at valid with a note', lone.status === 'accepted' && lone.grantedTier === 'valid' && lone.notes.join().includes('independent author'), lone);
  const hash = snippetHash(parseIntakeIssue(proven).snippet);
  const quorum = run(proven, ctx({ priorVerified: [{ author: 'bob', snippetHash: hash, tier: 'game-proven' }] }));
  ok('a second independent author unlocks game-proven', quorum.grantedTier === 'game-proven', quorum);
  ok('the same author twice does not count', run(proven, ctx({ priorVerified: [{ author: 'alice', snippetHash: hash, tier: 'game-proven' }] })).grantedTier === 'valid');
  const perf = (after: string) => form({ tier: 'performance-measured', game: 'session id: r\nlog clean: yes', metrics: `before: pitfalls=2 timers=3 runtimeMs=4.5\nafter: ${after}` });
  ok('a performance claim needs an improvement without regression',
    run(perf('pitfalls=2 timers=3 runtimeMs=4.5')).status === 'rejected' && run(perf('pitfalls=3 timers=1 runtimeMs=1')).status === 'rejected' && run(perf('pitfalls=0 timers=1 runtimeMs=1.5')).status === 'accepted');
  const existing = [{ id: 'md-count-ships-in-a-sector', title: 'Count ships in a sector', snippetHash: 'other' }];
  const repl = run(form(), ctx({ existing }));
  ok('a replacement alone is staged for a second proof and the owner', repl.status === 'needs-quorum' && repl.replacement, repl);
  const repl2 = run(form(), ctx({ existing, priorVerified: [{ author: 'bob', snippetHash: snippetHash(parseIntakeIssue(form()).snippet), tier: 'valid' }] }));
  ok('two independent proofs open a replacement for owner review', repl2.status === 'accepted' && repl2.replacement && repl2.page!.id === 'md-count-ships-in-a-sector', repl2);
  ok('an identical published snippet is a duplicate', run(form(), ctx({ existing: [{ id: 'md-x', title: 'x', snippetHash: snippetHash(parseIntakeIssue(form()).snippet) }] })).status === 'rejected');
  ok('the verdict comment says the check is static', renderVerdictComment(good).includes('does not run your code'));
  return { pass: checks.every(c => c.pass), checks };
}
