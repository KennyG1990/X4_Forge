import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuntimeDebuggerAdapter, expectedInputFromLegacy, runtimeDeployLogBoundary } from '../src/server/runtimeDebuggerAdapter';
import { RuntimeDebugSessionStore } from '../src/lib/runtimeDebugSession';
import { RuntimeControl } from '../src/server/runtimeControl';
import { ActionReceiptStore } from '../src/lib/actionReceiptStore';
import { createGameLogEvidenceReader, readGameLogLoadEvidence } from '../src/server/gameLogLoadEvidence';
import { createLuaBootLogFold, readLuaBootManifest, summarizeLuaBootRun, type LuaBootRunState } from '../src/lib/luaBootCoverage';
import type { ModWorkspace } from '../src/types';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-log-freshness-'));
const log = path.join(root, 'debug.log'); fs.writeFileSync(log, '');
const now = Date.now();
const marker = (event: string, extra = {}) => 'FORGE-LIFECYCLE ' + JSON.stringify({ v: 1, modId: 'forge_regression_lab', event, ...extra });
const record = { workspaceId: 'ws_111111111111111111111111', workspace: { id: 'forge_regression_lab', name: 'Lab', contentId: 'forge_regression_lab', nodes: [], links: [] } as unknown as ModWorkspace };
const manifest = { 'content.xml': '<content id="forge_regression_lab"/>', 'md/lab.xml': '<mdscript name="lab"><cues/></mdscript>' };
const store = new RuntimeDebugSessionStore({ root: path.join(root, 'sessions'), maxBytesPerIngest: 1024 });
const adapter = new RuntimeDebuggerAdapter({ store, preferredLogPath: log, now: () => now, installedInventory: () => ({ complete: true, scannedAt: new Date(now).toISOString(), extensions: [] }) });
const expectedSteps = expectedInputFromLegacy(['marker:OLD_ONLY']);
const brief = () => adapter.buildBrief({ record, manifest, expectedSteps }).payload;
const control = new RuntimeControl(path.join(root, 'control'), new ActionReceiptStore({ root: path.join(root, 'receipts') }), true, () => now);
const principal = { kind: 'agent' as const, id: 'fixture_agent', label: 'Fixture agent', scope: 'deploy' as const, deployAuthorized: true };
const checks: Record<string, boolean> = {};
try {
  const deploy = {
    workspaceId: record.workspaceId,
    modId: 'forge_regression_lab',
    contentId: 'forge_regression_lab',
    workspaceName: 'Lab',
    workspaceHash: 'a'.repeat(16),
    deployedAt: new Date(now).toISOString(),
  };
  const baseline = adapter.recordSuccessfulDeploy(record.workspaceId, deploy);
  if (!process.argv.includes('--before')) {
    const boundary = baseline.ok ? runtimeDeployLogBoundary(baseline.snapshot, deploy) : undefined;
    checks.exactDeployHasEofBoundary = boundary?.logPath === log && boundary.offset === 0 && !!boundary.fileIdentity;
    checks.otherDeployHasNoEofBoundary = baseline.ok
      && runtimeDeployLogBoundary(baseline.snapshot, { ...deploy, workspaceHash: 'b'.repeat(16) }) === undefined;
    const retained = adapter.readDeployContext(record.workspaceId);
    checks.canonicalDeployIdAndEofAreRetained = retained?.info.contentId === deploy.contentId
      && retained.boundary?.logPath === log && retained.boundary.offset === 0;

    const historyLog = path.join(root, 'history.log');
    const readHistory = () => readGameLogLoadEvidence(historyLog, [deploy.modId], line => line === 'owned fault');
    fs.writeFileSync(historyLog, `[General] Loading extension ${deploy.modId}\nowned fault\n` + 'noise\n'.repeat(50_000));
    const history = readHistory();
    checks.loadAndFaultSurviveTail = history.tailStartByte > 0 && history.load?.offset === 0 && history.load.fault;
    checks.warmPollReusesHistory = readHistory().bytesScanned === 0;
    fs.writeFileSync(historyLog, `[General] Loading extension x4_${deploy.modId}\n`);
    checks.rewriteCannotBorrowLoadFromAnAlias = readHistory().load === null;
    fs.appendFileSync(historyLog, `[General] Loading extension ${deploy.modId}`);
    const pendingLoad = readHistory();
    checks.partialLoadLeavesCoverageUnknown = pendingLoad.load === null && pendingLoad.coverageLimited;
    fs.appendFileSync(historyLog, '\n');
    const finishedLoad = readHistory();
    checks.completedLoadRecoversCoverage = finishedLoad.load !== null && !finishedLoad.coverageLimited;

    const widgetLog = path.join(root, 'widget-history.log');
    const readWidget = (owner = deploy.modId) => readGameLogLoadEvidence(widgetLog, [deploy.modId], () => false, undefined, owner);
    const loadLine = `[General] Loading extension ${deploy.modId}\r\n`;
    fs.writeFileSync(widgetLog, loadLine + '[=ERROR=] 25.1 CWidgetController::UpdateFrame() - Validation error: Invalid cell content\r\nstack traceback:\r\n');
    const openGroup = readWidget();
    checks.openWidgetGroupHasIncompleteHistory = openGroup.load?.fault === false && openGroup.coverageLimited;
    fs.appendFileSync(widgetLog, `[string "extensions/${deploy.modId}/ui/fixture.lua"]:42: in function onShowMenu\r\n`);
    checks.ownedWidgetFrameDoesNotCloseGroup = readWidget().coverageLimited;
    fs.appendFileSync(widgetLog, '[=ERROR=] 25.2 Failed to create view for menu Fixture_Hub. Reloading UI\r\n');
    const closedGroup = readWidget();
    checks.closedWidgetGroupLatchesExactFolderFault = closedGroup.load?.fault === true && !closedGroup.coverageLimited;
    checks.noPhysicalOwnerWithholdsWidgetAttribution = readWidget('').load?.fault === false;
    fs.appendFileSync(widgetLog, 'noise\n'.repeat(50_000));
    const agedGroup = readWidget();
    checks.widgetFaultSurvivesTailWithoutRawTrace = agedGroup.tailStartByte > 0 && agedGroup.load?.fault === true
      && !agedGroup.tail.includes('Fixture_Hub');
    checks.warmWidgetPollReusesHistory = readWidget().bytesScanned === 0;
    fs.appendFileSync(widgetLog, loadLine);
    checks.exactLoadClearsHistoricalWidgetFault = readWidget().load?.fault === false;

    // #57: a deploy-anchored load record survives more than one scan window of later log growth,
    // and a fresh reader (sidecar restart) catches up from the recorded deploy boundary.
    const anchoredLog = path.join(root, 'anchored.log');
    fs.writeFileSync(anchoredLog, 'pre-deploy line\n'.repeat(100));
    const anchoredStat = fs.statSync(anchoredLog);
    const anchoredFence = { at: new Date(Date.now() + 60_000).toISOString(), boundary: {
      logPath: anchoredLog, fileIdentity: `dev:${anchoredStat.dev}:ino:${anchoredStat.ino}`, offset: anchoredStat.size } };
    const readAnchored = (owner = '') => readGameLogLoadEvidence(anchoredLog, [deploy.modId], line => line === 'owned fault', anchoredFence, owner);
    fs.appendFileSync(anchoredLog, `[General] Loading extension ${deploy.modId}\n`);
    const loadOffset = anchoredStat.size;
    checks.anchoredLoadIsRead = readAnchored().load?.offset === loadOffset;
    fs.appendFileSync(anchoredLog, 'ordinary engine line\n'.repeat(900_000));
    const grown = readAnchored();
    checks.anchoredLoadSurvivesWindowGrowth = grown.load?.offset === loadOffset && grown.load.fault === false && grown.coverageLimited;
    const caughtUp = readAnchored();
    checks.anchoredReaderCatchesUpToCompleteCoverage = caughtUp.load?.offset === loadOffset && !caughtUp.coverageLimited;
    const restarted = readAnchored('fresh_reader_subject');
    checks.freshReaderStartsAtDeployBoundary = restarted.from === loadOffset && restarted.load?.offset === loadOffset
      && restarted.coverageLimited;
    checks.freshReaderReachesCompleteCoverage = !readAnchored('fresh_reader_subject').coverageLimited;
    fs.appendFileSync(anchoredLog, 'owned fault\n');
    checks.anchoredFaultAfterCatchUpIsLatched = readAnchored().load?.fault === true && readAnchored('fresh_reader_subject').load?.fault === true;

    const bootLog = path.join(root, 'lua-boot.log');
    const bootFiles = ['ui/observed.lua', 'ui/silent.lua'];
    const bootManifest = readLuaBootManifest(JSON.stringify({ version: 1, files: bootFiles }),
      '<addon name="BootProbe"><environment type="menus"><file name="ui/observed.lua"/><file name="ui/silent.lua"/></environment></addon>');
    assert.equal(bootManifest.status, 'valid');
    const marker = (run: string, payload: string) => `[FORGE-LUA-BOOT] mod=${deploy.contentId} run=${run} ${payload}\n`;
    const boot = (run: string) => marker(run, 'phase=begin') + marker(run, 'file=ui/observed.lua') + marker(run, 'phase=complete');
    const reader = createGameLogEvidenceReader<LuaBootRunState>();
    const readBoot = () => summarizeLuaBootRun(bootManifest,
      reader.read(bootLog, deploy.contentId, createLuaBootLogFold(deploy.contentId, bootFiles),
        undefined, { revision: 'exact', observationOnly: true }).evidence);
    fs.writeFileSync(bootLog, boot('before_observation'));
    checks.preObservationBootIsUnknown = readBoot().missing === null && readBoot().needsReloadUiAfterLoad === false && readBoot().advisory === null;
    fs.appendFileSync(bootLog, boot('after_observation'));
    const completeBoot = readBoot();
    checks.completeBootNamesOneMissingMarker = completeBoot.missing === 1
      && completeBoot.needsReloadUiAfterLoad === true
      && /needs \/reloadui after the load/i.test(completeBoot.advisory || '');
    const olderBootLog = path.join(root, 'old-lua-boot.log');
    fs.writeFileSync(olderBootLog, boot('old_replacement'));
    reader.invalidate(bootLog, deploy.contentId);
    for (let index = 0; index < 17; index++) reader.invalidate(bootLog, `absent-${index}`);
    checks.invalidatedRegistrationCannotBorrowRun = readBoot().missing === null;
    fs.renameSync(bootLog, bootLog + '.saved');
    fs.renameSync(olderBootLog, bootLog);
    checks.replacementFromBeforeRevisionCannotBorrowRun = readBoot().missing === null;
    fs.writeFileSync(bootLog, boot('copied_old_run'));
    checks.sameFileRewriteCannotBorrowRun = readBoot().missing === null;
    fs.appendFileSync(bootLog, boot('fresh'));
    checks.freshBootAfterRewriteRestoresCoverage = readBoot().run === 'fresh' && readBoot().missing === 1;
  }
  fs.appendFileSync(log, marker('save-loaded') + '\nOLD_ONLY\n' + marker('helper-ready', { boot: 'boot1', ts: Math.floor(now / 1000) }) + '\n');
  let p = brief(); const firstSession = p.session.sessionId;
  checks.initialExpectedObserved = p.expectedSteps.some(x => x.observed);
  fs.appendFileSync(log, '\n'.repeat(1500) + marker('save-loaded') + '\n');
  p = brief();
  const subject = () => ({ workspaceId: record.workspaceId, modId: 'forge_regression_lab', head: 'a'.repeat(16), payload: p });
  const body = { requestId: '1'.repeat(32), command: 'refreshmd', expectedModId: 'forge_regression_lab', expectedWorkspaceHash: 'a'.repeat(16), expectedSessionId: firstSession!, reason: 'Isolated log backlog regression' };
  let refusal = '';
  try { control.request(subject(), body, principal); } catch (e) { refusal = (e as { code: string }).code; }
  const read = (p as typeof p & { logRead?: { state: string; unreadBytes: number; pendingLineBytes: number } }).logRead;
  checks.backlogReported = read?.state === 'catching-up' && read.unreadBytes > 0;
  checks.backlogNotCurrent = p.session.state !== 'current' && !p.verdict.currentSession;
  checks.backlogExpectedNotCurrent = p.expectedSteps.every(x => !x.observed);
  checks.backlogHelperUnavailable = !control.status(subject()).helperAvailable;
  checks.reloadRefused = refusal === 'RUNTIME_LOG_NOT_CURRENT';
  checks.noQueueOrReceipt = !fs.existsSync(path.join(control.channel(record.workspaceId), 'request.txt')) && !fs.existsSync(path.join(root, 'receipts'));
  if (process.argv.includes('--before')) {
    console.log(JSON.stringify({ reproduced: !checks.backlogNotCurrent && !checks.reloadRefused, oldSessionRetained: p.session.sessionId === firstSession, refusal, checks }));
  } else {
    p = brief();
    checks.catchUpFindsNewSave = p.session.sessionId !== firstSession && p.expectedSteps.every(x => !x.observed);
    fs.appendFileSync(log, 'OLD_ONLY\n'); p = brief();
    checks.caughtUpEvidenceRecovers = p.session.state === 'current' && p.expectedSteps.some(x => x.observed);
    const partial = marker('save-loaded'); fs.appendFileSync(log, partial.slice(0, 20)); p = brief();
    checks.partialCannotClaimCurrent = p.session.state !== 'current' && p.expectedSteps.every(x => !x.observed) && !p.verdict.currentSession;
    fs.appendFileSync(log, partial.slice(20) + '\n'); p = brief();
    checks.completeBoundaryClearsOldEvidence = p.session.state === 'current' && p.expectedSteps.every(x => !x.observed);
    fs.appendFileSync(log, 'OLD_ONLY'); p = brief();
    checks.unterminatedEvidenceWithheld = p.expectedSteps.every(x => !x.observed) && p.session.state !== 'current';
    fs.appendFileSync(log, '\n'); p = brief();
    checks.terminatedEvidenceRecovers = p.expectedSteps.some(x => x.observed) && p.session.state === 'current';
    fs.appendFileSync(log, marker('helper-ready', { boot: 'boot2', ts: Math.floor(now / 1000) }) + '\n'); p = brief();
    const queued = control.request(subject(), { ...body, expectedSessionId: p.session.sessionId }, principal);
    checks.caughtUpReloadStillQueues = queued.request?.status === 'queued-awaiting-evidence' && !queued.gameVerified;
    fs.appendFileSync(log, marker('reload-invoked', { boot: 'boot2', ts: Math.floor(now / 1000), requestId: body.requestId, command: body.command }) + '\n'); p = brief();
    checks.caughtUpInvocationStillObserved = control.status(subject()).request?.status === 'invocation-observed';
    fs.appendFileSync(log, 'partial'); p = brief();
    checks.priorInvocationNotFreshDuringPartial = control.status(subject()).request?.status === 'log-not-current' && !control.status(subject()).helperAvailable;

    // Real files mutate during the store read, not between two ordinary polls.
    for (const mode of ['growth', 'replacement', 'deletion'] as const) {
      const raceLog = path.join(root, mode + '.log'); fs.writeFileSync(raceLog, '');
      let mutate = false;
      const raceStore = new RuntimeDebugSessionStore({ root: path.join(root, mode), read: (file, position, length) => {
        const fd = fs.openSync(file, 'r'); const bytes = Buffer.alloc(length);
        let count: number; try { count = fs.readSync(fd, bytes, 0, length, position); } finally { fs.closeSync(fd); }
        if (mutate) {
          mutate = false;
          if (mode === 'growth') fs.appendFileSync(file, marker('save-loaded') + '\n');
          else if (mode === 'deletion') fs.unlinkSync(file);
          else { fs.renameSync(file, file + '.old'); fs.writeFileSync(file, marker('save-loaded') + '\n'); }
        }
        return bytes.subarray(0, count);
      } });
      const raceAdapter = new RuntimeDebuggerAdapter({ store: raceStore, preferredLogPath: raceLog, installedInventory: () => ({ complete: true, scannedAt: new Date(now).toISOString(), extensions: [] }) });
      raceAdapter.recordSuccessfulDeploy(record.workspaceId, { modId: 'forge_regression_lab', workspaceName: 'Lab', workspaceHash: 'a'.repeat(16), deployedAt: new Date(now).toISOString() });
      fs.appendFileSync(raceLog, 'OLD_ONLY\n'); mutate = true;
      const race = raceAdapter.buildBrief({ record, manifest, expectedSteps }).payload;
      checks[mode + 'DuringReadWithheld'] = race.session.state !== 'current' && !race.verdict.currentSession && race.expectedSteps.every(x => !x.observed);
    }
    console.log(JSON.stringify({ pass: Object.values(checks).every(Boolean), checks }));
    assert.ok(Object.values(checks).every(Boolean), JSON.stringify(checks));
  }
} finally { fs.rmSync(root, { recursive: true, force: true }); }
