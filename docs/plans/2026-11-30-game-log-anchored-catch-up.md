# #57: game-log load evidence catches up from the deploy boundary instead of skipping ahead

Task: `seenByX4` / `loadedCleanly` must stay anchored to the recorded deploy log boundary for the whole session, not decay once the load scrolls past the scan window.
Lane: FULL | Status: see the owning issue checkpoint

## Reproduction [REPRODUCED]
- Current `main`: `readGameLogLoadEvidence` with a trusted deploy boundary, a log that grows by more than one scan window (16 MiB) after the extension load, and a read before and after the growth.
- Result: the first read finds the load (`offset 54000`). The read after growth returns `load: null`, with the scan starting at `size - 16 MiB`. A fresh reader, as after a sidecar restart, also returns `load: null`.
- `game-log/status` then reports `loadEvidence: outside-tail-window`, and `loadedCleanly` drops from `true` to `null` with no game event.
- Cause: when the cursor could not be reused (growth larger than one window, or no prior cursor), `scanGameLog` restarted from the newest window and dropped the evidence it already held.

## Change
`src/server/gameLogLoadEvidence.ts`: a deploy-anchored read (a trusted deploy boundary, or a log created after the deploy) never skips evidence it has not read.
- **Continuing cursor:** it keeps its evidence and reads the next window from where it stopped.
- **Fresh reader:** it starts at the deploy boundary instead of the newest window.
- **Each read** scans at most one window (16 MiB) and reports `coverageLimited` until it reaches the end of the log.
- **Unanchored reads** (no deploy fence, or observation-only readers) keep the previous newest-window behaviour.

Status mapping is unchanged, so the effect during catch-up is honest:
- the load stays found, so `seenByX4: true`;
- `loadedCleanly` is `null` while coverage is limited, then `true` or `false` once the reader reaches the end;
- a fault anywhere after the load still latches.

## Tests
`scripts/runtime-log-freshness.selftest.ts` (`test:deploy-reload`, in Quality CI) gains six checks. On the old reader, five of them fail and the first passes:
- `anchoredLoadIsRead`
- `anchoredLoadSurvivesWindowGrowth`
- `anchoredReaderCatchesUpToCompleteCoverage`
- `freshReaderStartsAtDeployBoundary`
- `freshReaderReachesCompleteCoverage`
- `anchoredFaultAfterCatchUpIsLatched`

## Rollback
Revert the commit.

## Follow-up: keep the anchor across a sidecar restart
- **Problem [REPRODUCED in the dev sidecar]:** `GET /api/agent/game-log/status` (and `/api/agent/runtime/game-log`) used only the in-memory last deploy. After a sidecar restart there was no deploy fence, so the read was unanchored and the load scrolled out of the window again. With a 20 MB log, `seenByX4` and `loadedCleanly` were both `null`, and `loadEvidence` read `incomplete-log-coverage`.
- **Change:** `gameLogDeployInfo(modId)` prefers the in-memory deploy for that mod. Otherwise it recovers the retained per-workspace deploy context (the runtime debugger keeps it with the recorded log boundary) and caches it.
- **Dev evidence:** recorded a deploy, appended a load line and 20 MB of log, restarted the sidecar, then polled three times.
  - Poll 1: `deployed: true`, `seenByX4: true`, `loadedCleanly: null`, `loadEvidence.scannedFromByte` at the load line, coverage limited.
  - Poll 2: `loadedCleanly: true`, coverage complete.
  - Poll 3: 0 bytes rescanned.
