# Forge knowledge wiki: design and staged plan

- **Status:** APPROVED design (decisions in section 7a). Read side built; intake form, `docs/knowledge/`, the mirror workflow and the intake gate are staged in the repository.
- **Date:** 2026-11-30. **Tracking issue:** see the [Feature] issue that links this file.
- **Goal:** the Forge's accumulated knowledge (how-to methods, proven Mission Director, AI script and Lua snippets, which approach works) lives in one public place, every installed Forge reads it, and proven improvements flow in without anyone editing the wiki by hand.

## 1. What already exists (reconciliation)

| Piece | Where | Relevance |
|---|---|---|
| In-app guides, patterns, Lua snippets and recipes | `src/lib/forgeKnowledge.ts`, `modPatterns.ts`, `luaSnippets.ts`, `modRecipes.ts`, shown in `WikiBrowser` | The content the wiki will mirror and extend |
| A pattern library with proof tiers | `src/lib/patternLibrary.ts`: statuses `draft`, `verified_static`, `proven_in_game`, `canonical`, `superseded`; receipts (`staticClean`, `gameSessionId`, `debugLogClean`, `portable`); metrics (`pitfallCount`, `pollingTimerCount`, `runtimeCostMs`); `evaluatePatternPromotion`; a portability check that rejects mod-specific globals | The proof model and the "is it better" rule already exist and are pure functions. The server-side gate reuses them |
| Sanitizer for paths and keys | `shared/evidencePack.ts` (`sanitizeEvidenceText`, `evidenceTextLeaks`) | Reused to scrub candidates before submission and again at the gate |
| A GitHub wiki | The repository currently has the wiki feature OFF (`has_wiki: false`) and no wiki repository exists | Enabling it and creating the first page is an owner action |

## 2. Principles

1. **Read-only clients.** Every installed Forge only reads. No client holds a credential that can write anywhere. A token inside an extension is extractable and would let anyone contaminate the repository.
2. **One write path, server-side.** A gate with its own repository-scoped credential is the only writer.
3. **Evidence, not opinion.** Nothing is promoted or replaced without measurable proof, using the tiers in section 5.
4. **Opt-in, OFF by default.** Contribution is a user choice made per submission; nothing is uploaded by default.
5. **The user's code is the user's.** Only the user's own snippet, stripped of names and paths, with an explicit license grant at submission.
6. **No republishing of third-party documentation.** The Egosoft modding wiki stays an in-app cached import with links.
7. **Public hygiene.** Nothing sanitized-in is private; no mod we learned from is named.

## 3. Architecture

```
 Forge (every install)  ---- read ---->  published wiki (GitHub wiki repo, public)
        |                                   ^
        | submit candidate (opt-in)         | publish (only the gate writes)
        v                                   |
   intake channel  ---->  GATE (GitHub Action / App)  ---->  review PR for replacements (owner approves)
```

### 3.1 Why the wiki is a published surface, not the review surface

GitHub wikis have **no pull requests, no required reviews and no branch protection**: an editor either can push or cannot. To meet "replacing a canonical snippet waits for the owner's approval", the recommended design keeps the **reviewable source in the main repository** (`docs/knowledge/`, normal pull requests and CODEOWNERS) and lets a workflow **mirror** the merged content to the wiki. The wiki then stays a read-optimised, always-consistent projection. Alternative: write straight to the wiki and rely on its git history for rollback (simpler, no review step; rejected for replacements).

### 3.2 GitHub specifics (checked)

- A workflow can push to its own repository's wiki repository (`<repo>.wiki.git`) with the automatic `GITHUB_TOKEN` when the job declares `permissions: contents: write`; cross-repository pushes need a different credential. Source: the documentation of public wiki-publishing actions, not a first-party GitHub page. **Treat as unverified until the first run.** ([GitHub Wiki Action](https://github.com/marketplace/actions/github-wiki-action), [GITHUB_TOKEN docs](https://docs.github.com/en/actions/security-guides/automatic-token-authentication))
- GitHub provides **no API for wiki content**; the wiki is a git repository. ([Publish to GitHub Wiki](https://github.com/marketplace/actions/publish-to-github-wiki))
- A sidebar and footer are supported through `_Sidebar.md` and `_Footer.md`. ([GitHub Docs: documenting your project with wikis](https://docs.github.com/en/communities/documenting-your-project-with-wikis))
- By default only collaborators can edit a public repository's wiki; keep "Restrict editing to collaborators only" on. ([GitHub Docs: changing access permissions for wikis](https://github.com/github/docs/blob/main/content/communities/documenting-your-project-with-wikis/changing-access-permissions-for-wikis.md))
- Search engines index a wiki only when the repository has 500 or more stars and public editing is off. ([About wikis](https://docs.github.com/en/communities/documenting-your-project-with-wikis/about-wikis)) This does not affect the in-app reader.
- Page and size limits are not documented on the pages read here **(unverified)**. The design sets its own caps (section 4.2) and does not depend on GitHub's.
- The wiki is currently disabled and no wiki repository exists, so enabling it and creating the first page is a prerequisite.

## 4. Read side (staged: library, cache and CLI now; sidecar route and Wiki page tab next)

### 4.1 What a client does

1. If the setting "Show the Forge knowledge wiki" is on (proposed default ON for reading; reading sends no user data), fetch the **manifest** `index.json` from the wiki repository's raw URL with an ETag.
2. For each page whose `sha256` differs from the cache, fetch it, verify the hash, and store it in a Forge-owned cache folder. Anything that fails verification is dropped, never rendered.
3. Render the cached pages in the existing Wiki page as a new section beside the guides, patterns, Lua snippets and recipes, with each entry showing its proof tier.
4. Offline or on any error: render the last good cache and say how old it is. Never write anywhere except the cache.

No git binary is needed: raw HTTPS fetches plus a manifest are enough (raw URLs for wiki files are an assumption to verify on first publish).

### 4.2 Manifest and safety rules (implemented in `shared/knowledgeWiki.ts`)

- `index.json`: `{ schema: "forge.knowledge-wiki.v1", generatedAt, pages: [{ id, title, category, tier, path, sha256, bytes, updatedAt }] }`.
- Caps: manifest at most 256 KiB, at most 500 pages, each page at most 128 KiB, ids and paths limited to `[a-z0-9._-]` with no `..`, categories from a fixed list, tiers from the fixed list.
- Pages are Markdown rendered by the existing sanitizing renderer; code blocks are shown, never executed or applied automatically.
- The egosoft wiki is not part of this feed and is never copied into it.

### 4.3 Source of truth for the reader

The reader trusts the manifest only for what to fetch and verifies each page against the hash listed in it. The manifest is produced by the publishing workflow, which is the only writer. A signed manifest is a later hardening step (alternative: pin the expected wiki commit).

## 5. Proof tiers and "better"

Tiers map onto the existing pattern statuses so there is one vocabulary:

| Wiki tier | Pattern status | Required evidence | Who can verify |
|---|---|---|---|
| `valid` | `verified_static` | Passes the Forge validator, portability check (no mod-specific globals), sanitizer, license grant | The gate, by re-running the checks on the submitted bytes |
| `game-proven` | `proven_in_game` | Everything above plus a receipt: game session id, debug log clean for the snippet's markers, source hash | The gate checks consistency; it cannot run X4. Promotion requires agreement from at least two independent submissions with matching evidence |
| `perf-measured` | `canonical` | Everything above plus `before` and `after` metrics (pitfall count, polling timers, runtime cost) from the same harness; strictly better with no regression | Same quorum rule, plus the existing `strictImprovement` rule |

"Better" means: no worse on every metric and strictly better on at least one, measured by the Forge's own harness, on at least two independent submissions. A claim of "faster" without metrics stays at `valid`. Replacing an existing canonical snippet always goes through owner review at first (section 3.1); the old version is kept as `superseded` with a link.

## 6. Write path (candidate contribution)

### 6.1 What a candidate contains

Snippet text, domain, title, intent signature, the validation result, the receipt (session id, log-clean flag, source hash), optional before and after metrics, the contributor's license grant (proposed CC0 or MIT, chosen by the contributor), and a client-computed sanitizer report. Nothing else: no file paths, mod names, ids or account names. The user sees the exact payload and a diff before sending (the evidence pack's preview-first pattern).

### 6.2 Intake options (decision for the owner)

| Option | How it works | Needs a GitHub account | Credential exposure | Notes |
|---|---|---|---|---|
| **A. Intake endpoint in front of a GitHub App** (recommended) | The client posts the sanitized candidate over HTTPS to a small hosted endpoint; the endpoint holds the App credential, rate-limits, validates the schema and size, and opens a labelled issue or dispatches the gate | **No** | App key lives only on the endpoint, never in the client | Needs a host (a serverless function is enough) and abuse controls; the gate still re-verifies everything |
| B. `repository_dispatch` or issue created by the client | Client calls the GitHub API directly | Yes, and a token | A token with write scope would ship to every user | Rejected: extractable |
| C. Prefilled issue form opened in the browser | The client opens a prefilled issue-form URL; the user submits it | **Yes** | None | Simplest and safest; low volume; a good fallback for users who want to see exactly what is posted |
| D. Manual export (the evidence-pack style ZIP) the user attaches to an issue | No automation | Yes | None | Zero infrastructure; very low volume |

Recommendation: **A** for volume with **C** as the zero-infrastructure fallback in the first release. Submissions with no GitHub account are possible only through **A**.

### 6.3 The gate

A GitHub Action (the repository's own token) triggered by the intake. It must, in order: parse and bound the payload; run the sanitizer and a secret scan; verify the license grant; re-run the validator and portability check on the submitted bytes; deduplicate against existing entries; evaluate the tier with `evaluatePatternPromotion` and the quorum rule; for a **new** entry, open a pull request adding it under `docs/knowledge/` at its proven tier; for a **replacement**, open a pull request that requires owner review. Merging triggers the publish workflow that regenerates the wiki pages, `_Sidebar.md` and `index.json`. Users never edit the wiki and the gate never trusts client-side claims.

Abuse controls: schema and size caps, per-source rate limits at the endpoint, a daily intake budget, labels for triage, and a kill switch (a repository variable the endpoint checks).

### 6.4 Opt-in and privacy

Contribution is OFF by default and has two separate controls: "offer to contribute proven snippets" (prompts after a proven result) and per-submission consent with a visible payload. Only the user's own code is eligible; code the Forge generated from a user's request is theirs to submit; code copied from other mods is not (the client cannot prove authorship, so the license grant states it and the gate may reject dubious entries).

## 7. Open decisions for the owner

1. **Gate and intake channel.** Recommended: intake endpoint plus GitHub App (A), review PR for replacements, wiki as the mirrored publication surface. Alternatives: write directly to the wiki with the repository token and no review (simpler, no approval step); issue-form only (C) with no hosted infrastructure.
2. **Review location.** PRs on `docs/knowledge/` in the main repository (recommended) versus a separate content repository versus no review.
3. **Quorum rule.** Two independent submissions for `game-proven` and `perf-measured` (recommended) versus one.
4. **License grant.** CC0 (recommended: no attribution friction) versus MIT.
5. **Default for the read side.** ON (recommended; read-only, no user data) versus OFF.

## 7a. Decisions (owner approved the recommended picks, 2026-11-30)

1. **Intake:** starts with a prefilled GitHub issue form (no infrastructure). An intake endpoint plus GitHub App comes later, only if volume justifies it.
2. **Review:** the source of truth is `docs/knowledge/` in this repository, changed through pull requests the owner approves. A workflow mirrors merged content to the wiki.
3. **Replacing a canonical snippet** needs two independent proofs plus the owner's pull-request approval.
4. **License:** contributed snippets are CC0.
5. **Read side:** ON by default, with an OFF setting.
6. **Naming rule:** the third-party UI framework may be named only as a "compatible with" target. Existing mentions are not scrubbed; the rule is recorded here.
7. **Seed batch approved:** 4 patterns, 5 Lua snippets, 2 guides and 3 recipes, all at the `valid` tier.

Owner steps done: the wiki is enabled on the repository and its first page `Home` exists as a placeholder saying pages are workflow-published and CC0; the wiki repository now exists, so the mirror can push to it.

## 8. Seed proposal (NOT pushed; for confirmation)

Nothing goes to the wiki until the owner confirms this list. Candidates, all authored inside this repository:

| Group | Entries (ids) | Notes |
|---|---|---|
| Patterns (`modPatterns.ts`, 4) | `kill_capture_group`, `order_dispatch`, `station_shortage_read`, `relation_eligibility` | Currently labelled canonical in the app but without game receipts; seed at `valid` until receipts exist |
| Lua snippets (`luaSnippets.ts`, 5) | `md_to_lua_event`, `lua_to_md_signal`, `async_http_request`, `menu_registration`, `guarded_update_loop` | Guarded patterns already portability-checked; seed at `valid` |
| Guides (`forgeKnowledge.ts`) | `mdscript_order_override_suspension`, `luaui_button_3_steps` | Our own write-ups; the other guides mainly summarise and link the Egosoft wiki and stay in-app |
| Recipes (`modRecipes.ts`, 3) | `faction_kill_reward`, `timed_message`, `gamestart_patrol` | Starter recipes; seed after a review for wording |
| **Excluded** | the UI-extensions compatibility guide (`luaui_*_compat`), `reference_ai_anti_hallucination` | The first is about a third-party framework by name (its id, title and link), which the public-hygiene rule keeps out of the wiki; the second is product positioning, not a method |
| **Not Egosoft content** | `egosoftUrl` links | Links only; no Egosoft text is copied into the wiki |

Each seeded page would carry: a title, the snippet, an anti-pattern example, the rationale, the proof tier, the validation date, and the license line. Seeds from this repository carry the repository's license.

## 9. Delivery status

| Step | Content | Status |
|---|---|---|
| 1 | Design document and tracking issue | Done |
| 2 | Read side library, cache and CLI (`shared/knowledgeWiki.ts`, `src/lib/knowledgeWikiClient.ts`, `npm run knowledge:pull`) | Done; verified against the live wiki (14 pages pulled and hash-verified) |
| 3 | Sidecar route and a "Forge knowledge" tab in the Wiki page, with the ON/OFF setting | Queued for a machine window (route registries, installed proof) |
| 4 | Owner enables the wiki | Done |
| 5 | `docs/knowledge/` seed batch (14 pages, CC0) and the mirror workflow | Done; first run published to the wiki with the repository `GITHUB_TOKEN` (no secret needed) |
| 6 | Intake: "Knowledge candidate" issue form | Done |
| 7 | Gate workflow (static verification, labels, staged branch, pull request) | Done; smoke-tested on a real issue. Opening the pull request itself needs the repository setting "Allow GitHub Actions to create and approve pull requests" (currently off); until then the gate leaves a one-click compare link |
| 8 | In-app candidate builder (preview-first, OFF by default) | Not started |

### Operating notes

- **The mirror:** merging to `docs/knowledge/` on `main` runs `Knowledge mirror`, which rebuilds Home, `_Sidebar.md`, `index.json` and the pages and pushes to the wiki. It is the only writer. Verified: `GITHUB_TOKEN` with `contents: write` can push to this repository's wiki.
- **The gate:** it runs the checks in `shared/knowledgeIntake.ts` (parse the form, bounds, leak scan, XML or Lua syntax, evidence completeness, tier quorum, duplicate and replacement rules). It has no game and no schema corpus, so a maintainer runs the full validator on the page before merging (`npm run validate:mod` with a corpus). Maintainers can set the repository variable `KNOWLEDGE_DENY_TERMS` (comma list) so private terms are refused by both the gate and the mirror without being written in the repository.
- **Review:** `.github/CODEOWNERS` assigns `docs/knowledge/` to the owner. It is advisory until branch protection requires code-owner review.
- **Naming rule:** the third-party UI framework may be named only as a "compatible with" target; existing mentions were not scrubbed.
- **Seeds corrected on the way:** validating the seed snippets against the full corpus found three real defects in the built-in content, now fixed: recipe `show_help` text was quoted twice, and two pattern `debug_text` values were not valid expressions. All seed MD snippets now validate with no findings.
