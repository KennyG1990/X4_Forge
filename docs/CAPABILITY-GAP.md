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
| Unpack / repack `.cat`/`.dat` | **Y** (catalog tool) | **Y** (read in place without extracting; writes new catalogs) | **Y** (pack/unpack utilities) | - | **Y** (wraps the official tool) | **P**: deploys catalog format; reference checks need an unpacked corpus |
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

## What the Forge already does better

1. **Close the loop with the running game.** Marker readback, game-log load evidence anchored to the deploy, Lua boot coverage and receipts exist in the Forge and in none of the other tools read here.
2. **One validation engine behind every surface.** Studio, native editor, CLI, MCP and the deploy verdict share the same diagnostics, so a finding in one place is the finding everywhere. The new named-file mode (`validate:mod -- <root> --file ...`) makes that check take seconds.
3. **Safe, reversible changes.** Patch simulation before apply, stale-plan refusal, atomic apply with checkpoints, receipts and recovery. Only the agent-hook toolkit approaches this, and it guards an agent rather than the edit itself.
4. **Visual authoring with round-trip fidelity** for Mission Director logic, with raw nodes preserved. No other tool in this set offers a graph.
5. **Whole-project reasoning:** effective base/DLC/extension documents, load-order winners, MD to Lua event wiring, and package completeness.
6. **Honest limits.** Findings carry coverage gaps ("unavailable", "incomplete") instead of silent passes; the new faction matrix and evidence pack follow the same rule.

## Gaps the Forge should close, ranked

Ranking = value to modders first, then effort (low is better). Existing issues are linked rather than duplicated.

| # | Gap | Value | Effort | Existing owner | Action |
|---|---|---|---|---|---|
| 1 | **No unpack step: read game catalogs in place.** Other tools read `.cat`/`.dat` directly; the Forge needs a separately prepared unpacked corpus, which is the first thing a new modder trips on. | High | Medium | Rust catalog crate in #139 (architecture, owner decision pending) | New [Feature] for a TypeScript reader feeding the existing corpus, independent of the Rust slice |
| 2 | **CI distribution.** A published command-line checker and a ready workflow let a mod repository gate itself without installing the Studio. The engine exists (`x4validate`); only packaging, docs and a sample workflow are missing. | High | Low | none | New [Feature] |
| 3 | ~~Editor polish: code lens, inlay hints, folding~~ **Withdrawn (correction 2026-11-30):** the Forge already ships all three (see the table row above); the first draft searched only `src/`, not `vscode-extension/`. | n/a | n/a | n/a | #156 closed as not a gap |
| 4 | **Version migration advisor** (a mod written for an older X4 version checked against the current schemas, with a migration map). | Medium-high | Medium | #13, #10 | Prioritise inside #13; no new issue |
| 5 | **Galaxy authoring helpers** (sector/highway consistency, region generation). | Medium | High | #43, #90 | Keep as planned: #90 narrowed first |
| 6 | **Shareable rebalance recipes/plugins** (the transform-library style of the customizer tool). | Medium | Medium | `bulkTransformRecipe` groundwork; no issue | Defer; revisit after #91 and #89 |
| 7 | **3D asset pipeline.** | Medium | Very high | none | Out of scope: point to the official Blender tools |

## Notes and caveats

- This is a feature-level comparison from documentation, not a hands-on benchmark. Diagnostic accuracy and false-positive rates of each tool were not measured here; the Forge's own corpus audits (zero false positives on vanilla for the vanilla-precedent lint) are the only measured numbers cited, and they are in the linked issues.
- X4CodeSense's detailed capabilities beyond its README (rename through patches, code lens, inlay hints, folding) come from release-note titles seen in a search result; the README itself does not list them. 
- The community catalog and generator tools change often; statuses are as listed by the Egosoft wiki on the date above.
