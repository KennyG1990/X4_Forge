# Capability gap assessment: X4 Forge Studio versus the X4 modding tool landscape

- **Date:** 2026-11-30. **Scope:** tools a modder uses to author, validate, package and test X4: Foundations extensions.
- **Method:** each tool's own pages were read (links below); the Forge column comes from this repository's README and code. Claims I could only see in a search snippet or a secondary page are marked **(unverified)**. Vendor claims about the Forge come from its own docs and are marked **(self-reported)** where no test in this repository proves them.
- **Not a ranking of products.** Several tools solve different problems (3D assets, universe layout). Gaps are only counted where the Forge's stated purpose (author, validate, package, deploy, prove in X4) overlaps.

## Sources

| Id | Source | What it was used for |
|---|---|---|
| S1 | Egosoft wiki, [Modding Support](https://wiki.egosoft.com/X4%20Foundations%20Wiki/Modding%20Support/) | The official tool list and statuses |
| S2 | Egosoft wiki, [X Catalog Tool](https://wiki.egosoft.com/X4%20Foundations%20Wiki/Modding%20Support/X%20Catalog%20Tool/) | Existence of the official catalog tool (page title only; body not read) **(unverified detail)** |
| S3 | [X4CodeSense repository](https://github.com/chemodun/X4CodeSense) and its [Marketplace page](https://marketplace.visualstudio.com/items?itemName=X4DevTools.x4codesense) | Feature list; release notes v1.0 to v1.2 seen only in search results **(unverified detail)** |
| S4 | [X4 Customizer](https://github.com/bvbohnen/X4_Customizer/) | Features, interfaces, validation scope |
| S5 | [x4-claude-toolkit](https://github.com/WingedGuardian/x4-claude-toolkit) | Cross-file diff validation, hooks, migration map |
| S6 | [ioTools](https://github.com/iomatix/ioTools-X4Foundations) | Batch wrappers, web tool, font tool |
| S7 | Egosoft wiki, [Mission Director Guide](https://wiki.egosoft.com/X%20Rebirth%20Wiki/Modding%20support/Mission%20Director%20Guide/) | Official stance on XSD-based editing |
| S8 | Forge [README](../README.md), `docs/ENGINEERING.md`, source under `src/lib` | The Forge column |

Not verified: the Sector Creator tool (its repository URL I tried returned 404; it is described in S1-adjacent search results and the Forge's own issue #43), the editor extension distributed through a mods site (page blocked, 403), and any Nexus-hosted tool's current version.

## Capability table

Legend: **Y** = offered per the cited source; **P** = partial; **-** = not offered / not found in the source; **?** = could not verify.

| Capability | Egosoft tools (S1/S2) | X4CodeSense (S3) | X4 Customizer (S4) | x4-claude-toolkit (S5) | ioTools (S6) | X4 Forge Studio (S8) |
|---|---|---|---|---|---|---|
| Unpack / repack `.cat`/`.dat` | **Y** (catalog tool) | **Y** (read in place without extracting; writes new catalogs) | **Y** (pack/unpack utilities) | - | **Y** (wraps the official tool) | **Y**: lazy indexed reads (`openLazyCatalogSet`), background install-catalog cache, and `.cat`/`.dat` deploy |
| Live diagnostics for MD and AI scripts | - | **Y** | - | P (cross-file diff checker, CLI) | - | **Y** |
| Schema-aware completion and hover | - (XSD in a generic XML editor, S7) | **Y** (language server) | - | - | - | **Y** |
| Expression/type checking against `scriptproperties` | - | **Y** | - | - | - | **Y** (scriptproperty chains, vanilla-precedent lint) |
| Navigation, rename, quick fixes | - | **Y** (rename via patches, per release notes) **(unverified detail)** | - | - | - | **Y** (navigation, symbol rename, quick fixes) |
| Code lens (reference counts), inlay hints, folding | - | **Y** per release notes v1.1/v1.2 **(unverified detail)** | - | - | - | **Y** (`vscode-extension/src/x4IdeFeatures.ts`: reference code lenses for MD cues/libraries and AI labels, `{page,id}` and datatype inlay hints, XML folding) |
| XML `<diff>` patch authoring | - | Checks diff documents | **Y** (read/write, automatic diff generation) | P (checks selectors) | - | **Y** (workbench, simulation, atomic apply with undo) |
| Diff selector resolves against merged base+DLC+mods tree | - | **?** | P (extension error checking) | **Y** | - | **Y** (effective-tree resolution, load-order winners) |
| Mod conflict and load-order inspection | - | - | P | P (load-order tier) | - | **Y** |
| Visual Mission Director graph | - | - | - | - | - | **Y** (unique in this set) |
| Wares, jobs, translation, UI/Lua authoring surfaces | - | Lua `ReadText` checks | Parameterized transforms of game files | - | Font tools; job editor (basic) | **Y** |
| Bulk numeric rebalance transforms | - | - | **Y** (plugin transforms, analyses) | - | - | **Y** (bounded corpus transforms, simulation first) |
| Standalone CLI for CI | - | **Y** (`x4-script-check`) | **Y** (batch scripts) | **Y** | - | **Y** (`x4validate`, now with named-file mode); not published as a package |
| MCP / agent interface | - | **Y** (`x4-script-mcp`) | - | n/a (agent hooks) | - | **Y** (capability-gated MCP and agent API) |
| Safe packaging and deploy with receipts and rollback | - | - | - | P (backups, loss canary) | - | **Y** |
| Prove it in the running game (marker readback, load evidence, boot coverage) | - | - | - | - | - | **Y** (unique in this set) |
| Version migration advisor (7.x to 9.0) | - | **?** | - | **Y** | - | P (tracked as #13) |
| Universe / sector / highway authoring | **Y** (community tools listed: sector, universe and region generators) | - | - | - | - | P (read-only inspectors planned: #43, #90) |
| 3D asset import/export, animations, paintmods | **Y** (Blender mod tools, converters) | - | - | - | - | - (out of scope) |
| Agent safety hooks (no writes to reference data, backups) | - | - | - | **Y** | - | **Y** (write gates, receipts, recovery) |

Tool statuses from S1 worth knowing: the older asset converter and the animation converter are marked outdated in favour of the Blender tools; several generators are marked work in progress.

## Per-capability detail: what others do, what the Forge has, the gap, value and cost

Value = benefit to a working modder (High / Medium / Low). Cost = rough effort to close (Low = days, Medium = 1 to 2 weeks, High = weeks or an architecture decision). Status is as of this document.

| # | Capability | What the other tool does (source) | What the Forge has | Gap | Value | Cost | Status |
|---|---|---|---|---|---|---|---|
| 1 | Use the game's own catalogs without unpacking | X4CodeSense reads `.cat`/`.dat` in place and can write catalogs (S3); the Egosoft catalog tool and X4 Customizer pack and unpack (S1, S4) | Lazy indexed reader (`openLazyCatalogSet`), `.pck` decompression, opt-in versioned/substitution layer inspection, install-catalog cache, and catalog writer | Vanilla cache isolates `subst_` layers by default; opt-in layer flags handle mods/versions | High | Medium | Closed (#154): lazy indexed reader, explicit layer support, and background install-catalog cache shipped |
| 2 | Run checks in CI from a repository | X4CodeSense ships a command-line checker for CI (S3); the Claude toolkit ships a validator CLI (S5) | `x4validate` CLI with text, JSON, SARIF and GitHub formats, named-file mode, composite Action, guide and sample workflow | Not published as a standalone npm release package | High | Low | Closed (#155): hardened Action runner + hosted CI proof shipped |
| 3 | Version migration advice (older X4 to 9.0) | The Claude toolkit carries a 7.x to 9.0 migration map and an XSD-based check (S5) | Versioned cited rules (`migrationLint.ts`), deterministic repair preview & refusal (`migrationAdvisor.ts`), target XSD/`<diff>`/`scriptproperties` audit via `npm run migrate:mod` | Multi-version comparison GUI lab tracked separately (#13) | Medium-high | Medium | Closed in v1 (#157 gap #3): CLI migration report & safe mechanical repair preview shipped |
| 4 | Galaxy and highway authoring or checking | Community sector, universe and region generators listed by the Egosoft wiki (S1) | Read-only galaxy map; diff-aware cluster, sector, zone, jump-gate, and highway topology check (#90, #157 gap #5); sector editor integration planned (#43) | No guided authoring UI of sectors, zones and highways; topology validation shipped | Medium | High (authoring) / Low (more checks) | Partial: topology check complete (#90, #157 gap #5); guided editor open (#43) |
| 5 | Shareable rebalance recipes | X4 Customizer offers parameterized transforms and analyses as plugins (S4); the Egosoft wiki lists a macro table editor and a diff generator (S1) | Bounded numeric bulk transforms, simulation first, shareable named `.recipe.json` metadata + 4 presets in Studio, and `npm run recipe:run` CLI for version re-runs | None | Medium | Medium | Closed (#157 gap #4): schema metadata, Studio presets, and `recipe:run` CLI shipped |
| 6 | Reference code lens, inlay hints, folding | X4CodeSense release notes mention them (S3, unverified detail) | All three ship in `vscode-extension/src/x4IdeFeatures.ts` | None | n/a | n/a | Not a gap (correction) |
| 7 | Load-order and diff-selector validation against the merged tree | The Claude toolkit checks that every `sel=` resolves against base, DLC and enabled mods (S5) | Effective-tree resolution, selector analysis, load-order winners, patch simulation | Parity | n/a | n/a | Parity |
| 8 | Agent and MCP interface | X4CodeSense ships an MCP server (S3) | Capability-gated MCP and agent API (120 aliases) | Parity; the Forge has more write-side safety | n/a | n/a | Parity or ahead |
| 9 | 3D assets, animations, paintmods | Egosoft Blender mod tools and community converters (S1) | None | Whole domain missing | Medium | Very high | Out of scope: point to the official tools |

## Top five gaps to close (proposed)

1. **Catalogs in place:** closed (#154) with `openLazyCatalogSet` (lazy zero-extraction reads + `.pck` decode), explicit `--game-version` / `--include-subst` layer inspection (`ext_NN_diff_vNNN`, `ext_vNNN`, `subst_NN`, `subst_vNNN`), and the background install-catalog cache (vanilla reference corpus keeps `subst_` isolated off by default).
2. **CI checker distribution:** publish an npm package or a pinned release asset (#155 composite Action and hosted CI proof closed).
3. **Version migration advisor:** closed in v1 on #157 (`npm run migrate:mod` with cited breaking rules, `<diff>`/XSD/`scriptproperties` breakages, deterministic repair preview/apply, and non-mechanical refusals); multi-version profile comparison UI remains on `#13`.
4. **Rebalance recipes:** closed on #157 (named `.recipe.json` metadata, 4 built-in presets in Studio, and `npm run recipe:run` simulation-first CLI with ownership stamping and vanished-target pruning).
5. **Galaxy authoring:** diff-aware cluster, sector, zone, jump-gate, and highway topology checks shipped (#90, #157 gap #5); guided sector authoring integration remains an open product decision (#43).

## What the Forge already does better

1. **Close the loop with the running game.** Marker readback, game-log load evidence anchored to the deploy, Lua boot coverage and receipts exist in the Forge and in none of the other tools read here.
2. **One validation engine behind every surface.** Studio, native editor, CLI, MCP and the deploy verdict share the same diagnostics, so a finding in one place is the finding everywhere. The new named-file mode (`validate:mod -- <root> --file ...`) makes that check take seconds.
3. **Safe, reversible changes.** Patch simulation before apply, stale-plan refusal, atomic apply with checkpoints, receipts and recovery. Only the agent-hook toolkit approaches this, and it guards an agent rather than the edit itself.
4. **Visual authoring with round-trip fidelity** for Mission Director logic, with raw nodes preserved. No other tool in this set offers a graph.
5. **Whole-project reasoning:** effective base/DLC/extension documents, load-order winners, MD to Lua event wiring, and package completeness.
6. **Honest limits.** Findings carry coverage gaps ("unavailable", "incomplete") instead of silent passes; the new faction matrix and evidence pack follow the same rule.

## Notes and caveats

- Withdrawn from the first draft: editor polish (code lens, inlay hints, folding) is not a gap; the Forge already ships it.
- This is a feature-level comparison from documentation, not a hands-on benchmark. Diagnostic accuracy and false-positive rates of each tool were not measured here; the Forge's own corpus audits (zero false positives on vanilla for the vanilla-precedent lint) are the only measured numbers cited, and they are in the linked issues.
- X4CodeSense's detailed capabilities beyond its README (rename through patches, code lens, inlay hints, folding) come from release-note titles seen in a search result; the README itself does not list them. 
- The community catalog and generator tools change often; statuses are as listed by the Egosoft wiki on the date above.
