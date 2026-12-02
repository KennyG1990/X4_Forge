# Using X4 Forge to ship a mod — a field manual for AI agents

**Audience:** an agent whose job is to **build an X4: Foundations mod** through the Forge.
**Not** for agents developing the Forge itself — that is `AGENTS.md` (workflow) and `CODEX-ONBOARDING.md`
(architecture). This document is about *consuming* the Forge, and everything in it was paid for in
debugging time.

> **The one-line summary.** The Forge holds two things your assumptions do not: **the unpacked vanilla
> corpus** and **the authority to write the deployment**. Use it for both. Almost every hour lost building a
> mod goes to an API shape you guessed at, or a file you edited by hand.

---

## 1. Connect

The Forge exposes a local HTTP API. Two moving parts, both of which bite:

**Port drifts and cold CI start (#163).** The sidecar takes an ephemeral loopback listener per launch. Do not hardcode it or scan arbitrary sockets with `netstat`. Instead:
- **Discover a live IDE Forge:** read `~/.x4forge/latest.json` (`port`, `pid`, `startedAt`, `aliveAt`, `mode`) or run `node <extension>/out/mcp-bootstrap.js --resolve-json`, and confirm `GET /api/agent/schema` (`instance.pid` and `instance.port`; fresh `aliveAt` lives in `latest.json` and `--resolve-json`).
- **One-shot headless start for CI/scripts (no IDE open):** run `node <extension>/out/mcp-bootstrap.js --exec <command> [args...]` (with `X4FORGE_STORAGE_DIR` pointing at the extension storage directory holding your pre-minted `x4fk_` key). It discovers a live instance or cold-bootstraps a supervised sidecar, injects `X4FORGE_URL`, and cleans up + removes `latest.json` on exit.
- **Persistent headless serve for multi-step scripts:** run `node <extension>/out/mcp-bootstrap.js --headless --exit-on-stdin-eof`. It writes one readiness JSON line (`{ ok, baseUrl, source, instance, owned }`) to `stdout` and tears down cleanly on `SIGINT`/`SIGTERM` or `stdin` EOF. For pure offline checks with zero server needed, run `node dist/x4validate.cjs <mod-dir>`.

**The token is a credential.** `.studio-api-token` goes stale on relaunch; the durable credential is the
`x4fk_…` bearer key. **Never hardcode it in the mod repo.** A mod repo's `tools/` directory is mirrored into
the deployed mod folder, which is a *distributable* directory — a hardcoded key ships to anyone who installs
the mod. Resolve it from an env var, falling back to a file **outside** the repo:

```python
KEY = os.environ.get('X4_FORGE_KEY') or open(os.path.expanduser('~/.x4forge_key')).read().strip()
```

*(This happened. A bearer token reached the deployed mod folder and was caught by chance while reading a
deploy delta. See KB-7 in `ROADMAP.md`.)*

---

## 2. The workspace write and recovery loop

**`/api/fs/write` writes to the Mod Workspace Folder.** Read editable files with
`GET /api/fs/read?root=workspace&path=<relative-path>`. The read defaults to `workspace`. Use
`root=filesystem` or `root=deployment` when you explicitly need the deployed copy.

Keep the same workspace source throughout an edit.

| Step | Where |
|---|---|
| **Read** current content | the explicit workspace read endpoint |
| **Modify** in memory | — |
| **Write** | **through the Forge API** with the workspace read's `sha256` in `expectedSha256` |
| **Verify readback** | check `written.root`, `written.absolutePath`, `written.sha256` and `written.byteExact` |

The read decodes `content` as UTF-8. Its `bytes` and `sha256` describe the original file, even if
decoding replaced invalid bytes. Use the workspace read hash as the write precondition. If an older
Forge build omits it, hash the original workspace file on disk.

**Never hand-edit the deployment folder.** The Forge alone deploys. Hand-edited files are silently
overwritten on the next deploy, and — worse — they make the deployment stop being evidence of what the source
says.

If a workspace write returns HTTP 500, capture the response body up to 8 KiB. Record
`writeFailure.requestId`, `stage`, and `outcome` when present. Read the workspace file before retrying.
If its SHA-256 matches the requested bytes, those bytes are already present. If the reviewed old
bytes remain and the edit is still intended, send their SHA-256 as `expectedSha256`. Use
`expectedSha256: null` for a planned create after confirming the file is absent. For other bytes
or unavailable evidence, reconcile the workspace state before sending another write.

---

## 3. The seven traps

### 3.1 Line endings silently break multi-line anchors
Patching is `read → string-replace → write`. If the target file is **CRLF** and your search literal is
**LF**, a multi-line anchor **cannot match** — and single-line anchors keep working, so it stays invisible
until a large patch. Normalise before matching:

```python
E = '\r\n' if '\r\n' in s[:2000] else '\n'
def nl(t): return t.replace('\n', E)
old = nl('''...multi-line anchor...''')
assert s.count(old) == 1, 'anchor'      # ALWAYS assert the count
```

**Assert `count == 1` on every anchor.** A count of 0 is a silent no-op; a count of 2 patches the wrong site.
Label every assertion — an unlabelled `AssertionError` on line 177 tells you nothing.

### 3.2 A rejected import can return HTTP 200
Some payload shapes return **200 with garbage** instead of 4xx. **A success code is not proof the write
happened.** Always read back and compare. This is why byte-exact readback is non-negotiable rather than
belt-and-braces.

### 3.3 Node IDs are unstable across imports
Do not persist or key anything on them.

### 3.4 Validation has false positives *and* false negatives
The `scriptProperties` database is hand-curated, so it does both:
- **False positive:** `cargo.free.all` flagged unknown — it has 9 vanilla usages.
- **False positive:** `$offer.ware.name` read as the enum `ware.<id>`, so it looks up a ware called "name".
- **False negative:** `isdocked`, `isparked`, `dockedat` and three others passed clean and produced **99 live
  runtime errors**. In X4 a failed property lookup **aborts the entire expression**.

**Consequence for you: a clean validate is not proof.** Treat unknown-property warnings as *questions*, and
answer them against the corpus (§5), not by trusting either verdict.

### 3.5 Schema-clean is not runtime-correct
The schema declares no required children for `<create_order>`, but the **order id** resolves to
`aiscripts/order.*.xml` whose `<params>` block marks params `required="true"`. Issuing an order without them
is valid XML and a broken order. Same family: `<create_ship>` without a `<pilot>` child spawns a **crewless
hull** that cannot be commanded.

**Read the target order's own `<params>` block before issuing it.**

### 3.6 Hand-maintained version markers drift
A build marker added so a stale session announces itself **drifted within the hour** and told the player
something false. Gate it in the deploy script: *refuse to deploy if the code changed and the marker did not.*
A discipline you have to remember is not a discipline.

### 3.7 The deploy sweeps your working directory
`__pycache__/`, `.env`, result JSON and dev tooling land in the distributable mod folder. Keep the tree clean
and gitignore the by-products.

---

## 4. The pipeline

```
1. RECONCILE   read the roadmap, the existing code, and the methods library. Do not re-derive.
2. DOCUMENT    write the spec + acceptance criteria BEFORE implementing.
3. IMPLEMENT   patch through the Forge API, byte-exact readback, count-asserted anchors.
4. VALIDATE    POST /api/agent/project/validate  → loop to ok:true
               + syntax gate, unit tests, wiring gate (see §6)
5. DEPLOY      Preview, review, and apply through /api/agent/deploy-verify (below).
6. PROVE       IN-GAME. Not optional. See §7.
7. RECORD      write what you learned into the methods library.
```

### Check for active workspace work

Use `GET /api/agent/status` with the workspace's normal authorization headers.
`sourceCoordination.active` and `waiting` show participating Forge operations.
Even an unstamped workspace can see its own holder, operation, and timestamps.
Resource paths appear only for claims that overlap the imported source. Workspace-only
matches report an empty resource list. Manual Studio activity and desktop focus have
separate coordination.

### Recover an agent deploy after a lost response

Preview with `dryRun: true`. Review the effect and apply with all four expected preview
identities and `expectedTargetFingerprint` from the preview. Send a fresh
`x-forge-operation-id` for each intended apply. Keep that identifier with the workspace
and deploy key until you know the outcome.

Both native routes refuse to replace an occupied folder that declares a different
extension ID (`DEPLOY_TARGET_EXTENSION_ID_MISMATCH`). A nonempty folder without a
verifiable manifest ID returns `DEPLOY_TARGET_EXTENSION_ID_UNRESOLVED`. The refusal
identifies the selected folder before staging or receipt creation.

`DEPLOY_SNAPSHOT_NO_SPACE` is HTTP 507 at the `snapshot` stage with
`deployment.writeAttempted: false`. `storage.directory` identifies the backend’s
physical temporary directory and `storage.volume` gives its Windows path root.
`storage.payloadBytes` counts the selected file bytes before any filesystem overhead.
`storage.availableBytes` is a best-effort sample and can be omitted. Release space
there, or start Forge with a writable temporary location through `TEMP` and `TMP`
on Windows or `TMPDIR` on Unix. A managed sidecar inherits the IDE’s launch
environment. An independently started sidecar uses its own launch environment.
Keep isolated Dev temporary paths inside the physical Dev lab. Run a fresh preview
after resolving the storage error and use that preview for Apply.

Both native aliases return HTTP 503 with DEPLOY_CORPUS_UNAVAILABLE when Forge
cannot verify a required reference input. The corpus.resource field identifies
DLC inventory, schema inventory, or reference-file access. Validation is
incomplete and Forge returns no usable binding. Restore access to the unpacked
corpus or schema folder and request a new preview before retrying Apply. If
staging had already started, use the returned deployment and rollback fields
to understand what occurred before the refusal.

If the reply disappears, query `GET /api/agent/status?deployOperationId=<encoded-id>`
with the same deploy key and workspace headers. A committed receipt identifies the
historical write. `not-applied` means Forge verified that the retired local backend
never reached the managed write phase for this operation. The receipt can remain
`prepared`. The lookup can prove this only while Forge retains the exact recovery
record. A missing receipt or an unproven write phase leaves the outcome `unknown`.
Reusing a recorded operation ID refuses a second apply and returns the existing receipt
pointer. Start a fresh preview before deciding on a new operation.

Add `inspectDeployEffect=1` to the status lookup with the original deploy key
and workspace to recover the verified file-effect report. `effectReport.status`
is `available`, `unavailable`, `not-committed`, or `legacy`. Only `available`
includes the exact effect and its hash. Report availability is independent of
the recorded deployment outcome.

Check the GET `/api/agent/status` entry in `/api/agent/schema` before choosing
an optional inspection on a different Forge instance. Its
`query.inspectDeployTarget.enum` lists advertised target modes, and
`query.inspectDeployEffect.enum` lists the report flag. With no advertised
managed mode, treat current managed verification as unavailable. A receipt
lookup without those flags still describes the historical operation.

Add `inspectDeployTarget=1` to check the current destination using the original
deploy key and workspace. For a committed receipt with usable physical output
evidence, `targetObservation.targetState` is `matches-committed`,
`differs-from-committed`, or `absent`. A different target binding returns
`binding-mismatch`. Missing, linked, unstable, unreadable or oversized evidence
can return `unavailable`. Compare the whole installed extension tree, including
runtime-owned files. A mismatch does not identify which file changed. The
receipt still describes the historical Apply. This lookup needs no source
folder, works after rollback retention, and performs no Apply or recovery.

Use `inspectDeployTarget=managed` to check only the physical files written by a
committed agent deployment. `managedObservation.scope` is `managed-physical`.
On `matches-committed` or `differs-from-committed`, `checkedFiles` is the number
of recorded paths assessed, including `missingPaths` and `changedPaths`.
Preserved runtime files are outside this check. For a catalog deployment the
paths are the physical CAT/DAT files and any deployed loose files. `absent`
means the recorded destination is missing. `binding-mismatch` means Forge is
configured for a different destination. `unavailable` covers older receipts,
unverified evidence and targets that cannot be safely read. The committed
receipt and the separate `inspectDeployEffect=1` report remain historical.

If the retired backend recorded successful installed-byte, manifest and Doctor checks
before publishing the commit, status also returns `postchecks.status: "passed"` and
`postchecks.checkedAt`. This is historical evidence for the prepared operation. A
canonical committed receipt establishes its commit outcome.

An interrupted operation can include `reconciliation` with the saved
`targetBindingHash`, `beforeTargetFingerprint`, and `stagedTargetFingerprint`.
For a single-call comparison, run a fresh native preview of the same mod and
format with `dryRun: true` and `inspectDeployOperationId` set to the earlier ID.
On a successful preview, `previousOperation` reports `historicalOutcome` and
the observed `targetState`. It includes `historicalPostchecks` when that historical
evidence is available.
The states are `matches-before`, `matches-staged`, `matches-both`, and
`matches-neither`. A different target or format returns `binding-mismatch`.
Missing or unverified evidence gives `unavailable`. A match describes the files
the preview sees now. If preflight blocks the preview, use the status lookup for
the earlier outcome. To proceed, send a separate apply with the fresh preview
identities and a new operation ID.

If Forge returns `DEPLOY_RESPONSE_FAILED_AFTER_COMMIT`, its `deployRecord`
and `outcome: committed` describe the historical write even though the reply
is incomplete. Check `deployment.fidelityScope` before comparing files.
`current-deployment` refers to the verified commit, `attempted-deployment`
refers to an unverified attempt, and `none` covers preview, refusal, or an
exact restore to prior bytes.

`DEPLOY_COMMIT_OUTCOME_UNKNOWN` means receipt storage could not confirm the
outcome after the target passed its checks. Forge preserves the deployed files
and recovery snapshot. Use the operation lookup once receipt storage is available.

If the target changes after activation, `DEPLOY_OUTPUT_CHANGED` means Forge
did not verify a successful deploy. A readable changed tree has an incomplete
receipt. An absent or unreadable target leaves the outcome unknown and its
receipt prepared. Use the operation lookup before deciding whether to retry.

**On `autoReimport: true`:** if you write to the workspace on disk, the Forge's canvas graph is stale *by
construction* on every patch. Without this flag the deploy 409s at the source-sync stage every single time.

A path-based preview with the `deploy.receipt_history` coverage gap omits
remembered warning reviews. Forge can qualify a deploy with fresh matching
preview fields when current validation allows it. It does not record a new
last-green baseline or accept explicit finding approvals until the history
can be verified. Run a new preview after receipt history is restored.

When checking X4 after a deploy, `GET /api/agent/game-log/status?modId=<exact-id>` separates
recent diagnostics from `loadEvidence`. Read `states.loadedCleanly` with that evidence.
`null` means the available log cannot establish the result. A firing cue or marker can make
`seenByX4` true with only recent-log activity. A recognized load can predate the issue tail.
The exact deploy receipt proves the bytes written, and the log describes the game events it records.

When native deploy returns `effect.luaRegistration`, check the added paths and the restart
advisory. An unavailable comparison leaves the registration change unknown. Game-side
execution still needs its own evidence.

For per-file Lua boot evidence, include a root `forge-lua-boot.json` such as
`{"version":1,"files":["ui/menu.lua"]}`. Each path must also be registered in the
installed `ui.xml`. Emit `[FORGE-LUA-BOOT] mod=<content-id> run=<run-id> phase=begin`,
then `[FORGE-LUA-BOOT] mod=<content-id> run=<run-id> file=ui/menu.lua` from the
tracked file, and a matching `phase=complete` after the load window. Use a new
run ID for each boot in the same log. Read `luaBootCoverage` in game-log status
or Runtime Debugger. The compatibility watcher exposes it under
`runtimeDebugger`. A missing count is available after matching completion.
It counts absent markers. A manual install without a known deploy boundary
needs a fresh run after Forge starts observing.

In the addressed Runtime Debugger, `coverage.pendingUiCrash` identifies the
first and last complete lines of a widget crash still arriving in the log.
Coverage stays unconfirmed while that span is open. After the matching
traceback and reload arrive, the debugger reports one incident with any
verified extension ownership and source coordinates.

---

## 5. Ground every API shape in the corpus — the highest-value habit

The unpacked vanilla game (`md/`, `aiscripts/`, `libraries/*.xsd`) is the **definition of what works**. Before
using any element, attribute, order id or property:

```bash
rg -o '<create_order [^>]{0,80}' <corpus>/md | sort | uniq -c | sort -rn
```

**Report the usage count.** A shape used 40 times is canon; a shape used once may be special-cased. A shape
used zero times does not exist, whatever the schema implies.

Read the **surrounding context**, not just the matching line — child elements are where the bugs hide. The
crewless-ship bug came from research that reported only attributes.

**Anything you cannot find, say so.** "NOT FOUND, here is what I searched" is far cheaper than a confident
wrong answer that passes every gate and fails at runtime.

---

## 6. Tools every mod repo should carry

Version these *with the mod*, not in a scratch directory — a committed script that imports a module living in
`/tmp` is a script that cannot run.

| Tool | Catches |
|---|---|
| `forge.py` | port/auth discovery, read/write helpers with byte-exact readback |
| `deploy.py` | deploy-verify + fidelity proof + the build-marker gate |
| `luagate.py` | Lua syntax against **the game's actual runtime** (lupa ships LuaJIT 2.0, so you can gate offline) |
| `wiregate.py` | features whose event/param wiring goes nowhere |
| `logsweep.py` | new runtime errors in the game log since the last deploy |
| `*_test.py` | unit tests for pure logic — the only gate that ever catches a real bug pre-runtime |

### Fast check of named files (seconds, no deploy)

Run the Forge's XSD plus AI/MD lint on just the files you changed, straight from your source tree. It uses the
same engine and the same diagnostic codes as the deploy verdict (for example `XSD_ILLEGAL_CHILD` and
`aiscript.resume_label_unresolved`), so a Forge-only error surfaces before a long project-gate run:

```
npm run validate:mod -- "<source root>" --file aiscripts/order.x.xml --file md/y.xml [--unpacked "<unpacked X4>"] [--format json]
```

Paths are relative to the source root (or absolute inside it); anything outside the root is rejected and listed.
Exit 0 means no errors in the named files, 1 means errors, 2 means a usage failure. Checks that need the whole mod
(cross-file cue references, MD/Lua event coverage, project structure) are not judged on a subset: they are counted in
the "Named-file scope" line and in `namedFiles.skipped` of the JSON output, never reported as a pass. Pass
`--unpacked` (or set `X4_REFERENCE_ROOT`) so the MD schema and game-object reference checks run; the report states
when they are unavailable. Run the full validate or deploy before you ship.

### Validate a git worktree or directory read-only with parallel project gates

Validate any mod directory or external git worktree without switching the active Forge workspace or writing into the
source tree, and optionally execute declared root `forge.checks.json` Python gates in an isolated temporary directory
with a SHA-256 bound verdict receipt:

```
npm run validate:mod -- "<worktree or mod folder>" --read-only --run-gates --format json --receipt-out "<outside-file>.json"
```

Pass `--gates-parallel <1-8>` (or `--python <exe>`) if overriding `forge.checks.json`'s `maxParallelChecks`. `--receipt-out`
must point outside the validated folder, and `--read-only` cannot be combined with `--fix`.

### Manifest-driven release command

Define `forge.release.json` (`version: 1`, `releaseVersion`, `notesFile`, optional `contentVersion`, `strip` globs,
`stripBlocks`, `runGates`, and `targets`) at the mod root and run:

```
npm run release:mod -- "<mod folder>" --dry-run --json [--receipt-out "<outside-file>.json"]
npm run release:mod -- "<mod folder>" --out-dir "<outside-dir>" --receipt-out "<outside-file>.json"
```

The command reads the source tree read-only, strips declared dev/test files and inline blocks in memory, stamps
`content.xml`, validates the candidate + isolated `forge.checks.json` gates, builds and reopen-verifies the `<modId>/`
ZIP, refuses any planted secret before writing to disk, stops on the first failure, and prints a SHA-256 bound receipt.

### Read-only savegame witness queries

Query an `.xml` or `.xml.gz` X4 savegame read-only for test witnesses (player ships, faction relations on Egosoft's UI
scale, and known stations with buy offers; missing fields report `unavailable`, never guessed):

```
npm run save:witness -- "<save.xml.gz>" --query stations --owner-band ally --buys-ware hullparts --json
npm run save:witness -- "<save.xml.gz>" --query ships --has-pilot false --min-crew 1 [--unpacked "<X4 unpacked>"] --json
```

### Register a new module & registry preflight

Declare project registries and update hooks in root `forge.registries.json` (`version: 1`, `rules` matching globs such
as `ui/addons/**/*.lua` with `projectChecks` and `registries[].hook` scripts) and run:

```
npm run module:scaffold -- "<mod folder>" --preflight [--module ui/addons/my_mod/new_panel.lua] [--json]
npm run module:scaffold -- "<mod folder>" --add ui/addons/my_mod/new_panel.lua --run-gates [--dry-run] [--json]
npm run module:scaffold -- "<mod folder>" --register ui/addons/my_mod/existing_panel.lua --run-gates [--json]
```

Read-only `--preflight` names every required registry (`content.xml`, `ui.xml`, `forge.checks.json`, and project
registry files) plus any missing hook before long project gates run. `--add` / `--register` execute file edits and
Python registry hooks inside an isolated staging directory, verify post-hook consistency and optional `--run-gates`,
and leave `<mod folder>` unchanged on any preflight or hook failure.

---

## 7. The discipline that matters most

Measured over one long build session:

> **Bugs caught by static validation: ~0. Bugs caught by playing the game and reading `debuglog.txt`: all of
> them.**

Static gates prove *legality*. They cannot prove *behaviour*. So:

- **A clean deploy is not a working feature.** Report it as "shipped, unproven" until observed in-game.
- **Read the log after every test.** It is the only channel that has ever told the truth unprompted.
- **Exercise the failure path, not just the happy one.** A "verification" that only ran the success case is
  how six phantom properties shipped.
- **Never let a correct refusal look like a bug.** If the engine refuses, *say so on screen*. A silent correct
  refusal and a silent failure are indistinguishable to the person playing, and they will report your working
  feature as broken — correctly, because they had no way to tell.
- **Build a testbed command.** Ships, crew, cargo, fleet hierarchy and market data are preconditions for
  almost every test. Hitting those walls repeatedly costs more than automating them once.

---

## 8. Quick reference

| Endpoint | Use |
|---|---|
| `GET /api/agent/schema` | self-documenting endpoint list (public) |
| `GET /api/agent/workspace` | addressed workspace + `workspaceHash` and complete `snapshotHash` |
| `POST /api/agent/expressions/check` | Check one unsaved MD or AI-script expression with optional `variableTypes`. MCP exposes the same verdict as `check_expression` when the current key has authority. |
| `POST /api/agent/project/ai-navigation` | Find authored AIScript definitions and references in submitted XML. MCP exposes `navigate_ai_script` with the exact `project.ai.navigation@1` grant. |
| `POST /api/agent/project/md-navigation` | Look up a literal Mission Director cue or library definition or its references in submitted XML. MCP exposes `navigate_md_script` with the exact `project.md.navigation@1` grant. |
| `POST /api/agent/project/validate` | **Authoritative** compact verdict by default. Use `?detail=full` or body `detail: "full"` for layered findings, remediation capsules, and file lists. To expand a specific verdict, supply the same validation subject and its `resultId` as `expectedResultId` in the body. |
| `POST /api/agent/deploy-verify` | 10-stage compile + deploy preflight; requires explicit `path` or `workspace` |
| `GET /api/agent/selftest-index` | the oracle list |
| `GET /api/reference/status` | cheap authenticated probe — use for port discovery |

Mission Director navigation requires a key bound to the addressed workspace with `read` and `analyze` effects.
Send the project ID, name and authored files, the focused relative MD path, a zero-based UTF-16 offset, and
`definition` or `references` mode. `includeDeclaration` optionally adds the definition to references.
The snapshot hash identifies the ordered paths and text. Returned ranges refer to those exact bytes, including
unsaved edits and XML entity spelling. A resolved declaration can have zero references. Missing, ambiguous,
non-literal and unavailable selections have distinct statuses.

AIScript navigation accepts the same snapshot and caret shape with its own workspace-bound read/analyze grant.
An AIScript destination must match both the exact `aiscripts/<name>.xml` filename and the declared script name.
References include the declaration when requested. Source coordinates refer to the submitted XML.

**Related:** `AGENTS.md` (workflow), `CODEX-ONBOARDING.md` (architecture), `ROADMAP.md` §KNOWN BUGS
(current Forge defects with reproductions).
