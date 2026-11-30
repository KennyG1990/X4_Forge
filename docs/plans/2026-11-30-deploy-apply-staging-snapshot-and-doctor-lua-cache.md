# #97 follow-up: opt-in staging snapshot, staging stage timing, cached doctor Lua layer

Task: the open part of `#97` (bound apply speed): the `.forge-builds/loose` staging I/O. Measure it first, then make the per-deploy staging snapshot opt-in without deleting anything, and remove repeated work in the bound apply.
Lane: FULL | Status: see the owning issue checkpoint

## Measurement (dev sidecar, isolated copy of a large mod: 800 files, 54 MB, 258 Lua files / 10.9 MB) [REPRODUCED]
Bound apply stage timings before the change (seconds): import 6.8, compile 0.8, snapshot 3.8, validate 1.0 (the preview's validation is already reused), sourceRecheck 3.8, prepare 2.9, write 5.6, doctor 8.2, finalize 3.1. Total 36.1 s. The dry run on the same bytes took 52.9 s (validate 41.8 s).

- Every apply wrote `<Mod Workspace>/.forge-builds/loose/<mod>/.snapshots/snapshot_<stamp>.json`: the whole workspace, pretty-printed, **132,775,841 bytes**. Stringify plus write took 0.9 to 1.1 s, and the newest 5 are kept, so up to 664 MB per mod.
- The `doctor` stage re-ran the full Lua static analysis of every enabled extension after every write. In isolation, `analyzeLuaFiles` on the 258 files took 9 to 13 s, with identical findings each time. The extension-doctor route took 14.2 s on two back-to-back calls.

## Change
1. **Staging snapshot is opt-in.** `compileWorkspaceToFolder(..., options.writeSnapshot)`. Deploy resolves it as: `writeSnapshot` in the request body, then the saved `deploySnapshots` setting (`POST /api/schema/config`, boolean only), then off.
   - Off writes no snapshot and deletes none: the staging target still preserves its existing `.snapshots`.
   - On keeps the newest 5 (`DEPLOY_SNAPSHOT_RETENTION`).
   - `GET /api/schema/config` reports `deploySnapshots { enabled, source, retention }`. A deploy reports `stagingSnapshot { written, source, retention }`.
   - The deploy modal has a "Keep a workspace snapshot with each deploy" toggle.
   - Non-boolean values are refused before any write (`INVALID_DEPLOY_SNAPSHOTS`, `INVALID_WRITE_SNAPSHOT`).
2. **Staging is timed on its own** (`timings.stagesMs.staging`), so the staging copy is no longer hidden inside `write`.
3. **Cached doctor Lua layer.** The extension doctor serves the Lua findings, `filesScanned` and `runtimeScope` from a bounded process-local cache (2 entries, 32 MiB, cloned on hit).
   - The key is SHA-256 over each enabled non-DLC extension's folder, id, name, ui.xml bytes and every Lua file's path, source and bytes.
   - Any byte change misses. Only the fields the doctor reads are retained: the per-file UI lint models alone are about 32 MB of JSON.

## Result (same lab)
- Snapshot off: no new snapshot file, the existing one is untouched, staging 3.3 s.
- Doctor route: 15.4 s cold, then 3.6 s and 3.2 s, with byte-identical output (also identical to the pre-change output).
- The bound-apply `doctor` stage drops by the same amount whenever the Lua set is unchanged since the last doctor run (for example, an MD-only deploy).

## Tests
- `artifact-pipeline-selftest` (oracles):
  - a staging deploy without opt-in writes and deletes no snapshot;
  - an opted-in deploy keeps the newest five.
- `extension-doctor-selftest`, now run by `test:routes`:
  - the cached findings are identical;
  - a new Lua file is analysed afresh.
- `test:routes`:
  - the setting defaults off, persists on and off, and refuses non-boolean values;
  - a bad `writeSnapshot` writes nothing;
  - a default deploy writes no staging snapshot.

## Not done here (measured, recorded on the issue)
The apply still repeats the preview's import (5 to 7 s), deployment-snapshot capture (3.6 to 3.9 s) and source rechecks (3.8 to 4.8 s) on hash-identical bytes. Reusing the preview's captured snapshot needs a retained-temp lifecycle (ownership, expiry, crash cleanup), so it is a separate unit.

## Rollback
Revert the commit. Saved `deploySnapshots` values are ignored by older builds.
