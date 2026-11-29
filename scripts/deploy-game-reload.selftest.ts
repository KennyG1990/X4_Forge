import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ActionReceiptStore } from '../src/lib/actionReceiptStore';
import {
  classifyDeployReloadAdvisory,
  compareMdCueParents,
  type DeployReloadAdvisory,
} from '../src/lib/deployReloadAdvisory';
import { executeDeployGameReload } from '../src/server/deployGameReload';
import { installedAiScriptWitness } from '../src/server/installedAiScriptWitness';
import { installedLuaBootCoverage } from '../src/server/installedLuaBootCoverage';
import { RuntimeControl } from '../src/server/runtimeControl';
import { RuntimeDebuggerAdapter, runtimeDeployLogBoundary } from '../src/server/runtimeDebuggerAdapter';
import type { ModWorkspace } from '../src/types';

const MOD_ID = 'forge_reload_lab';
const WORKSPACE_ID = 'ws_333333333333333333333333';
const WORKSPACE_HEAD = 'a'.repeat(16);

const baseCounts = { md: 0, lua: 0, uiXml: 0, aiScripts: 0, otherRuntime: 0, nonRuntime: 0 };

function makeAdvisory(overrides: Partial<Extract<DeployReloadAdvisory, { status: 'classified' }>>): DeployReloadAdvisory {
  return {
    status: 'classified',
    action: 'reloadui',
    commands: ['/reloadui'],
    needsSavegameLoad: false,
    needsExtraReloadUiAfterLoad: false,
    needsFullRestart: false,
    restartMayBeRequired: false,
    summary: 'Hot-reload with /reloadui.',
    reasons: [],
    changedCounts: baseCounts,
    cueParentRestructures: [],
    addedLuaRegistrations: [],
    changedAiScripts: [],
    unchangedAiScriptWitnesses: [],
    ...overrides,
  };
}

async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-deploy-reload-'));
  const extRoot = path.join(root, 'game', 'extensions');
  const modDir = path.join(extRoot, MOD_ID);
  const uiDir = path.join(modDir, 'ui');
  const mdDir = path.join(modDir, 'md');
  const aiDir = path.join(modDir, 'aiscripts');
  fs.mkdirSync(uiDir, { recursive: true });
  fs.mkdirSync(mdDir, { recursive: true });
  fs.mkdirSync(aiDir, { recursive: true });

  const logPath = path.join(root, 'debuglog.txt');
  fs.writeFileSync(logPath, '');

  const receipts = new ActionReceiptStore({ root: path.join(root, 'receipts') });
  const control = new RuntimeControl(path.join(root, 'control'), receipts, true);
  const adapter = new RuntimeDebuggerAdapter({
    root: path.join(root, 'sessions'),
    preferredLogPath: logPath,
    installedInventory: () => ({ complete: true, scannedAt: new Date().toISOString(), extensions: [] }),
  });

  const record = {
    workspaceId: WORKSPACE_ID,
    workspace: { id: MOD_ID, name: 'Forge Reload Lab', contentId: MOD_ID, nodes: [], links: [] } as unknown as ModWorkspace,
  };
  const principal = { kind: 'agent' as const, id: 'agent_reload', label: 'Reload agent', scope: 'deploy' as const, deployAuthorized: true };

  const manifestFiles: Record<string, string> = {
    'content.xml': `<content id="${MOD_ID}" name="Forge Reload Lab" version="100"/>`,
    'md/lab.xml': '<mdscript name="Lab"><cues><cue name="ParentA"><cues><cue name="Worker"/></cues></cue></cues></mdscript>',
    'ui.xml': '<addon name="forge_reload_lab"><environment type="menus"><file name="ui/main.lua"/><file name="ui/new_panel.lua"/></environment></addon>',
    'ui/main.lua': 'DebugError("main")',
    'ui/new_panel.lua': 'DebugError("new_panel")',
    'forge-lua-boot.json': JSON.stringify({ version: 1, files: ['ui/main.lua', 'ui/new_panel.lua'] }),
  };

  const syncTargetFiles = () => {
    fs.writeFileSync(path.join(modDir, 'content.xml'), manifestFiles['content.xml']);
    fs.writeFileSync(path.join(modDir, 'ui.xml'), manifestFiles['ui.xml']);
    fs.writeFileSync(path.join(modDir, 'md', 'lab.xml'), manifestFiles['md/lab.xml']);
    fs.writeFileSync(path.join(uiDir, 'main.lua'), manifestFiles['ui/main.lua']);
    if (manifestFiles['ui/new_panel.lua']) {
      fs.writeFileSync(path.join(uiDir, 'new_panel.lua'), manifestFiles['ui/new_panel.lua']);
    }
    if (manifestFiles['forge-lua-boot.json']) {
      fs.writeFileSync(path.join(modDir, 'forge-lua-boot.json'), manifestFiles['forge-lua-boot.json']);
    } else {
      fs.rmSync(path.join(modDir, 'forge-lua-boot.json'), { force: true });
    }
    if (manifestFiles['aiscripts/order.test.xml']) {
      fs.writeFileSync(path.join(aiDir, 'order.test.xml'), manifestFiles['aiscripts/order.test.xml']);
    } else {
      fs.rmSync(path.join(aiDir, 'order.test.xml'), { force: true });
    }
  };
  syncTargetFiles();

  const lifecycleLine = (event: string, extra: Record<string, unknown> = {}) =>
    `FORGE-LIFECYCLE ${JSON.stringify({ v: 1, modId: MOD_ID, event, ...extra })}\n`;
  const bootLine = (run: string, part: string) => `[FORGE-LUA-BOOT] mod=${MOD_ID} run=${run} ${part}\n`;

  const channelQueue = path.join(control.channel(WORKSPACE_ID), 'request.txt');
  const seenRequests = new Set<string>();
  const runSyntheticCompanion = (
    onCommand: (cmd: 'refreshmd' | 'reloadui', reqId: string, boot: string) => void,
  ) => {
    let boot = 'boot_init_1';
    let ticks = 0;
    const heartbeat = () => fs.appendFileSync(logPath, lifecycleLine('helper-ready', { boot, ts: Math.floor(Date.now() / 1000) }));
    heartbeat();
    const timer = setInterval(() => {
      try {
        ticks += 1;
        if (ticks % 4 === 0) heartbeat();
        if (!fs.existsSync(channelQueue)) return;
        const data = fs.readFileSync(channelQueue, 'utf8');
        const m = /^([a-f0-9]{32})\|(refreshmd|reloadui)\|(\d+)\|([\w_-]+)\n$/.exec(data);
        if (!m) return;
        const [, reqId, cmd, , expectedBoot] = m;
        if (seenRequests.has(reqId) || expectedBoot !== boot) return;
        seenRequests.add(reqId);
        onCommand(cmd as 'refreshmd' | 'reloadui', reqId, boot);
        if (cmd === 'reloadui') {
          boot = `boot_reloaded_${seenRequests.size}`;
          heartbeat();
        }
      } catch { /* ignore polling cleanup race */ }
    }, 25);
    return () => clearInterval(timer);
  };

  let deployCounter = 0;
  const simulateDeploy = (advisory: DeployReloadAdvisory, opts: {
    mode: 'auto' | 'md' | 'ui' | 'full';
    marker: string | null;
    timeoutMs?: number;
    runtimeControlEnabled?: boolean;
    omitLogPath?: boolean;
  }) => {
    deployCounter += 1;
    syncTargetFiles();
    const deployedAt = new Date(Date.now() + deployCounter).toISOString();
    const deployInfo = {
      modId: MOD_ID,
      contentId: MOD_ID,
      workspaceName: 'Forge Reload Lab',
      workspaceHash: WORKSPACE_HEAD,
      deployedAt,
      deployedPath: modDir,
      deployReceiptId: `ar_${deployCounter.toString(16).padStart(64, '0')}`,
      deployedFingerprint: deployCounter.toString(16).padStart(64, 'b'),
    };
    const baseline = adapter.recordSuccessfulDeploy(WORKSPACE_ID, deployInfo);
    assert.equal(baseline.ok, true);
    const boundary = baseline.ok ? runtimeDeployLogBoundary(baseline.snapshot, { workspaceId: WORKSPACE_ID, ...deployInfo }) : undefined;

    const readBrief = () => {
      const brief = adapter.buildBrief({ record, manifest: manifestFiles, modId: MOD_ID, deployInfo });
      const luaBootCoverage = installedLuaBootCoverage({
        extensionsRoot: extRoot,
        target: modDir,
        modId: MOD_ID,
        logPath: opts.omitLogPath ? '' : logPath,
        fence: { at: deployedAt, boundary },
      });
      const aiScriptWitness = installedAiScriptWitness({
        extensionsRoot: extRoot,
        target: modDir,
        modId: MOD_ID,
        logPath: opts.omitLogPath ? '' : logPath,
        fence: { at: deployedAt, boundary },
      });
      return { ...brief.payload, luaBootCoverage, aiScriptWitness };
    };

    return executeDeployGameReload({
      config: { mode: opts.mode, marker: opts.marker, timeoutMs: opts.timeoutMs ?? 2500 },
      advisory,
      boundTo: {
        modId: MOD_ID,
        contentId: MOD_ID,
        sourceHash: 'c'.repeat(64),
        artifactHash: deployInfo.deployedFingerprint,
        bindingHash: 'd'.repeat(64),
        deployedFingerprint: deployInfo.deployedFingerprint,
        deployReceiptId: deployInfo.deployReceiptId,
        deployedAt,
        logFenceByte: boundary?.offset ?? null,
      },
      workspaceId: WORKSPACE_ID,
      workspaceHead: WORKSPACE_HEAD,
      runtimeControlEnabled: opts.runtimeControlEnabled ?? true,
      getSelectedLogPath: () => (opts.omitLogPath ? '' : logPath),
      readBrief,
      getControlStatus: subject => control.status(subject),
      requestReload: (subject, input, actor) => control.request(subject, input, actor),
      principal,
      pollIntervalMs: 25,
    });
  };

  let checks = 0;
  try {
    fs.appendFileSync(logPath, lifecycleLine('save-loaded'));

    // (e) Negative: game closed / companion absent (with old stale marker BEFORE deploy fence)
    fs.appendFileSync(logPath, 'STALE_BEFORE_DEPLOY_MARKER\n');
    const gameClosed = await simulateDeploy(makeAdvisory({ changedCounts: { ...baseCounts, lua: 1 } }), {
      mode: 'auto',
      marker: 'STALE_BEFORE_DEPLOY_MARKER',
      timeoutMs: 200,
    });
    assert.equal(gameClosed.loaded, false);
    assert.equal(gameClosed.status, 'not-loaded');
    assert.equal(gameClosed.commands.length, 0);
    assert.equal(gameClosed.markerCheck.status, 'missing');
    checks += 1;

    // Negative: runtime control disabled
    const disabled = await simulateDeploy(makeAdvisory({ changedCounts: { ...baseCounts, lua: 1 } }), {
      mode: 'auto',
      marker: null,
      runtimeControlEnabled: false,
    });
    assert.equal(disabled.loaded, false);
    assert.equal(disabled.status, 'runtime-control-disabled');
    checks += 1;

    // (a) Lua-only change -> /reloadui, marker matched, 2/2 Lua boot complete -> loaded: true
    let stopCompanion = runSyntheticCompanion((cmd, reqId, boot) => {
      assert.equal(cmd, 'reloadui');
      fs.appendFileSync(logPath, lifecycleLine('reload-invoked', { boot, ts: Math.floor(Date.now() / 1000), requestId: reqId, command: cmd }));
      fs.appendFileSync(logPath, bootLine('r1', 'phase=begin'));
      fs.appendFileSync(logPath, bootLine('r1', 'file=ui/main.lua'));
      fs.appendFileSync(logPath, bootLine('r1', 'file=ui/new_panel.lua'));
      fs.appendFileSync(logPath, bootLine('r1', 'phase=complete'));
      fs.appendFileSync(logPath, '[=ERROR=] 100.00 [LAB] BUILD_MARKER_A\n');
    });
    const luaRes = await simulateDeploy(makeAdvisory({ changedCounts: { ...baseCounts, lua: 1 } }), {
      mode: 'auto',
      marker: 'BUILD_MARKER_A',
    });
    stopCompanion();
    assert.equal(luaRes.loaded, true, luaRes.detail);
    assert.equal(luaRes.status, 'loaded');
    assert.deepEqual(luaRes.commands.map(c => c.command), ['reloadui']);
    assert.equal(luaRes.markerCheck.status, 'matched');
    assert.equal(luaRes.startCheck.observed, 2);
    checks += 1;

    // (g) Negative: stale pre-deploy marker cannot satisfy post-deploy check even when reloadui executes
    stopCompanion = runSyntheticCompanion((cmd, reqId, boot) => {
      fs.appendFileSync(logPath, lifecycleLine('reload-invoked', { boot, ts: Math.floor(Date.now() / 1000), requestId: reqId, command: cmd }));
      fs.appendFileSync(logPath, bootLine('r_stale', 'phase=begin'));
      fs.appendFileSync(logPath, bootLine('r_stale', 'file=ui/main.lua'));
      fs.appendFileSync(logPath, bootLine('r_stale', 'file=ui/new_panel.lua'));
      fs.appendFileSync(logPath, bootLine('r_stale', 'phase=complete'));
      // Notice BUILD_MARKER_A was in previous deploy before this deploy's log fence!
    });
    const staleMarkerRes = await simulateDeploy(makeAdvisory({ changedCounts: { ...baseCounts, lua: 1 } }), {
      mode: 'auto',
      marker: 'BUILD_MARKER_A',
      timeoutMs: 1200,
    });
    stopCompanion();
    assert.equal(staleMarkerRes.loaded, false, JSON.stringify(staleMarkerRes));
    assert.equal(staleMarkerRes.status, 'marker-missing', JSON.stringify(staleMarkerRes));
    checks += 1;

    // (b) Existing MD cue edit on a hybrid mod WITH forge-lua-boot.json still present on disk -> fast pass without /reloadui
    const mdStartedAt = Date.now();
    stopCompanion = runSyntheticCompanion((cmd, reqId, boot) => {
      assert.equal(cmd, 'refreshmd');
      fs.appendFileSync(logPath, lifecycleLine('reload-invoked', { boot, ts: Math.floor(Date.now() / 1000), requestId: reqId, command: cmd }));
      fs.appendFileSync(logPath, '[Scripts] *** MD_BUILD_MARKER_B\n');
    });
    const mdRes = await simulateDeploy(
      makeAdvisory({ action: 'refreshmd', commands: ['/refreshmd'], changedCounts: { ...baseCounts, md: 1 } }),
      { mode: 'auto', marker: 'MD_BUILD_MARKER_B' },
    );
    stopCompanion();
    assert.equal(mdRes.loaded, true, mdRes.detail);
    assert.equal(mdRes.status, 'loaded');
    assert.equal(mdRes.startCheck.configured, true);
    assert.deepEqual(mdRes.commands.map(c => c.command), ['refreshmd']);
    assert.match(mdRes.detail, /skipped \(no \/reloadui\)/i);
    assert.ok(Date.now() - mdStartedAt < 1500, `Expected MD-only reload to settle quickly without waiting for Lua boot; elapsed=${Date.now() - mdStartedAt}ms`);
    checks += 1;

    // Negative: invalid forge-lua-boot.json still fails closed even on MD-only /refreshmd
    const validBootManifest = manifestFiles['forge-lua-boot.json'];
    manifestFiles['forge-lua-boot.json'] = '{ invalid-json';
    stopCompanion = runSyntheticCompanion((cmd, reqId, boot) => {
      fs.appendFileSync(logPath, lifecycleLine('reload-invoked', { boot, ts: Math.floor(Date.now() / 1000), requestId: reqId, command: cmd }));
      fs.appendFileSync(logPath, 'MD_INVALID_MANIFEST_MARKER\n');
    });
    const invalidBootMdRes = await simulateDeploy(
      makeAdvisory({ action: 'refreshmd', commands: ['/refreshmd'], changedCounts: { ...baseCounts, md: 1 } }),
      { mode: 'auto', marker: 'MD_INVALID_MANIFEST_MARKER' },
    );
    stopCompanion();
    assert.equal(invalidBootMdRes.loaded, false);
    assert.equal(invalidBootMdRes.status, 'start-check-failed');
    manifestFiles['forge-lua-boot.json'] = validBootManifest;
    checks += 1;

    // (c) Partial Lua boot after savegame load (only 1/2 started) -> loaded: false, partial-boot; then extra /reloadui -> 2/2 -> loaded: true
    stopCompanion = runSyntheticCompanion((cmd, reqId, boot) => {
      fs.appendFileSync(logPath, lifecycleLine('reload-invoked', { boot, ts: Math.floor(Date.now() / 1000), requestId: reqId, command: cmd }));
      fs.appendFileSync(logPath, bootLine('r_partial', 'phase=begin'));
      fs.appendFileSync(logPath, bootLine('r_partial', 'file=ui/main.lua'));
      fs.appendFileSync(logPath, bootLine('r_partial', 'phase=complete'));
      fs.appendFileSync(logPath, 'BUILD_MARKER_C\n');
    });
    const partialRes = await simulateDeploy(
      makeAdvisory({
        action: 'reloadui_or_restart',
        commands: ['/reloadui'],
        needsExtraReloadUiAfterLoad: true,
        restartMayBeRequired: true,
        changedCounts: { ...baseCounts, lua: 1, uiXml: 1 },
        addedLuaRegistrations: ['ui/new_panel.lua'],
      }),
      { mode: 'auto', marker: 'BUILD_MARKER_C' },
    );
    stopCompanion();
    assert.equal(partialRes.loaded, false);
    assert.equal(partialRes.status, 'partial-boot');
    assert.equal(partialRes.startCheck.observed, 1);
    assert.equal(partialRes.startCheck.missing, 1);
    assert.match(partialRes.detail, /needs \/reloadui after the load/i);

    stopCompanion = runSyntheticCompanion((cmd, reqId, boot) => {
      assert.equal(cmd, 'reloadui');
      fs.appendFileSync(logPath, lifecycleLine('reload-invoked', { boot, ts: Math.floor(Date.now() / 1000), requestId: reqId, command: cmd }));
      fs.appendFileSync(logPath, bootLine('r_full2', 'phase=begin'));
      fs.appendFileSync(logPath, bootLine('r_full2', 'file=ui/main.lua'));
      fs.appendFileSync(logPath, bootLine('r_full2', 'file=ui/new_panel.lua'));
      fs.appendFileSync(logPath, bootLine('r_full2', 'phase=complete'));
      fs.appendFileSync(logPath, 'BUILD_MARKER_C2\n');
    });
    const afterExtraReloadUi = await simulateDeploy(
      makeAdvisory({
        action: 'reloadui_or_restart',
        commands: ['/reloadui'],
        needsExtraReloadUiAfterLoad: true,
        restartMayBeRequired: true,
        changedCounts: { ...baseCounts, lua: 1, uiXml: 1 },
        addedLuaRegistrations: ['ui/new_panel.lua'],
      }),
      { mode: 'ui', marker: 'BUILD_MARKER_C2' },
    );
    stopCompanion();
    assert.equal(afterExtraReloadUi.loaded, true, afterExtraReloadUi.detail);
    assert.equal(afterExtraReloadUi.status, 'loaded');
    assert.equal(afterExtraReloadUi.startCheck.observed, 2);
    checks += 1;

    // (d) Real compareMdCueParents move ParentA -> ParentB -> requires-savegame-load, zero commands
    const cueCmp = compareMdCueParents(
      'md/lab.xml',
      '<mdscript name="Lab"><cues><cue name="ParentA"><cues><cue name="Worker"/></cues></cue><cue name="ParentB"/></cues></mdscript>',
      '<mdscript name="Lab"><cues><cue name="ParentA"/><cue name="ParentB"><cues><cue name="Worker"/></cues></cue></cues></mdscript>',
    );
    const restructuredAdvisory = classifyDeployReloadAdvisory({
      firstInstall: false,
      catalogChanged: false,
      addedPaths: [],
      modifiedPaths: ['md/lab.xml'],
      deletedPaths: [],
      luaRegistration: null,
      mdCueComparison: cueCmp,
    });
    const restructureRes = await simulateDeploy(restructuredAdvisory, { mode: 'auto', marker: null });
    assert.equal(restructureRes.loaded, false);
    assert.equal(restructureRes.status, 'requires-savegame-load');
    assert.equal(restructureRes.commands.length, 0);
    assert.match(restructureRes.detail, /savegame load/i);
    checks += 1;

    // (f) Combined refreshmd + reloadui sequential ACK chaining
    stopCompanion = runSyntheticCompanion((cmd, reqId, boot) => {
      fs.appendFileSync(logPath, lifecycleLine('reload-invoked', { boot, ts: Math.floor(Date.now() / 1000), requestId: reqId, command: cmd }));
      if (cmd === 'reloadui') {
        fs.appendFileSync(logPath, bootLine('r_combo', 'phase=begin'));
        fs.appendFileSync(logPath, bootLine('r_combo', 'file=ui/main.lua'));
        fs.appendFileSync(logPath, bootLine('r_combo', 'file=ui/new_panel.lua'));
        fs.appendFileSync(logPath, bootLine('r_combo', 'phase=complete'));
        fs.appendFileSync(logPath, 'COMBO_MARKER\n');
      }
    });
    const comboRes = await simulateDeploy(
      makeAdvisory({
        action: 'refreshmd_and_reloadui',
        commands: ['/refreshmd', '/reloadui'],
        changedCounts: { ...baseCounts, md: 1, lua: 1 },
      }),
      { mode: 'full', marker: 'COMBO_MARKER' },
    );
    stopCompanion();
    assert.equal(comboRes.loaded, true, comboRes.detail);
    assert.deepEqual(comboRes.commands.map(c => c.command), ['refreshmd', 'reloadui']);
    assert.equal(comboRes.commands.every(c => c.status === 'invocation-observed'), true);
    checks += 1;

    // (h) Negative: post-reload owned X4 runtime error prevents loaded: true
    stopCompanion = runSyntheticCompanion((cmd, reqId, boot) => {
      fs.appendFileSync(logPath, lifecycleLine('reload-invoked', { boot, ts: Math.floor(Date.now() / 1000), requestId: reqId, command: cmd }));
      fs.appendFileSync(logPath, bootLine('r_err', 'phase=begin'));
      fs.appendFileSync(logPath, bootLine('r_err', 'file=ui/main.lua'));
      fs.appendFileSync(logPath, bootLine('r_err', 'file=ui/new_panel.lua'));
      fs.appendFileSync(logPath, bootLine('r_err', 'phase=complete'));
      fs.appendFileSync(logPath, `[=ERROR=] 200.00 extensions/${MOD_ID}/ui/main.lua:5: attempt to index global 'bad' (a nil value)\n`);
      fs.appendFileSync(logPath, 'ERR_MARKER\n');
    });
    const runtimeErrRes = await simulateDeploy(makeAdvisory({ changedCounts: { ...baseCounts, lua: 1 } }), {
      mode: 'ui',
      marker: 'ERR_MARKER',
    });
    stopCompanion();
    assert.equal(runtimeErrRes.loaded, false);
    assert.equal(runtimeErrRes.status, 'runtime-error');
    assert.ok(runtimeErrRes.runtimeErrors.count >= 1);
    checks += 1;

    // (i) Phase 2C: AI script change refuses hot-reload across all modes, catches stale witness even when Lua+marker match,
    // ignores stale pre-deploy witness before fence, transitions to loaded after savegame load + <init> witness,
    // and fails closed on invalid witness declarations.
    // Start a fresh save session after (h)'s intentional runtime error, and write a pre-deploy line BEFORE deploy fence.
    fs.appendFileSync(logPath, lifecycleLine('save-loaded'));
    fs.appendFileSync(logPath, `[Scripts] 250.0 *** aicontext<0x00>: [FORGE-AI-SCRIPT] mod=${MOD_ID} script=order.test hash=222222222222\n`);
    manifestFiles['aiscripts/order.test.xml'] = `<?xml version="1.0"?>
<aiscript name="order.test" version="2">
  <init><debug_text text="'[FORGE-AI-SCRIPT] mod=${MOD_ID} script=order.test hash=222222222222'" chance="100"/></init>
</aiscript>`;

    const aiChangedAdvisory = classifyDeployReloadAdvisory({
      firstInstall: false,
      catalogChanged: false,
      addedPaths: [],
      modifiedPaths: ['aiscripts/order.test.xml'],
      deletedPaths: [],
      luaRegistration: null,
      mdCueComparison: { status: 'checked', restructures: [] },
    });
    const aiRefusedRes = await simulateDeploy(aiChangedAdvisory, { mode: 'full', marker: 'SHOULD_NOT_RUN' });
    assert.equal(aiRefusedRes.loaded, false);
    assert.equal(aiRefusedRes.status, 'requires-savegame-load');
    assert.equal(aiRefusedRes.needsSavegameLoad, true);
    assert.equal(aiRefusedRes.commands.length, 0);

    // Pre-deploy hash=222222222222 cannot satisfy fenced witness -> awaiting-execution
    const preFenceBoundary = adapter.readDeployContext(WORKSPACE_ID)?.boundary;
    assert.ok(preFenceBoundary);
    const preFenceCheck = installedAiScriptWitness({
      extensionsRoot: extRoot,
      target: modDir,
      modId: MOD_ID,
      logPath,
      fence: { at: aiRefusedRes.boundTo.deployedAt!, boundary: preFenceBoundary },
    });
    assert.ok(preFenceCheck && preFenceCheck.status === 'awaiting-execution' && preFenceCheck.observed === 0);

    // Old resident AI script keeps running and logs old hash=111111111111 while Lua /reloadui + marker match -> ai-script-stale!
    stopCompanion = runSyntheticCompanion((cmd, reqId, boot) => {
      assert.equal(cmd, 'reloadui');
      fs.appendFileSync(logPath, lifecycleLine('reload-invoked', { boot, ts: Math.floor(Date.now() / 1000), requestId: reqId, command: cmd }));
      fs.appendFileSync(logPath, bootLine('r_ai_stale', 'phase=begin'));
      fs.appendFileSync(logPath, bootLine('r_ai_stale', 'file=ui/main.lua'));
      fs.appendFileSync(logPath, bootLine('r_ai_stale', 'file=ui/new_panel.lua'));
      fs.appendFileSync(logPath, bootLine('r_ai_stale', 'phase=complete'));
      fs.appendFileSync(logPath, 'AI_STALE_BUILD_MARKER\n');
      fs.appendFileSync(logPath, `[Scripts] 300.0 *** aicontext<0x11>: [FORGE-AI-SCRIPT] mod=${MOD_ID} script=order.test hash=111111111111\n`);
    });
    const staleAiReloadRes = await simulateDeploy(makeAdvisory({ changedCounts: { ...baseCounts, lua: 1 } }), {
      mode: 'ui',
      marker: 'AI_STALE_BUILD_MARKER',
    });
    stopCompanion();
    assert.equal(staleAiReloadRes.loaded, false, staleAiReloadRes.detail);
    assert.equal(staleAiReloadRes.status, 'ai-script-stale', staleAiReloadRes.detail);
    assert.equal(staleAiReloadRes.markerCheck.status, 'matched');
    assert.equal(staleAiReloadRes.startCheck.status, 'complete');
    assert.equal(staleAiReloadRes.aiScriptCheck?.status, 'stale-witness');
    assert.equal(staleAiReloadRes.aiScriptCheck?.files[0]?.observedToken, '111111111111');
    checks += 1;

    // After savegame load, new AI script <init> emits hash=222222222222 -> complete; and subsequent /reloadui returns loaded: true!
    fs.appendFileSync(logPath, lifecycleLine('save-loaded'));
    fs.appendFileSync(logPath, `[Scripts] 310.0 *** aicontext<0x22>: [FORGE-AI-SCRIPT] mod=${MOD_ID} script=order.test hash=222222222222\n`);
    const postLoadCheck = installedAiScriptWitness({
      extensionsRoot: extRoot,
      target: modDir,
      modId: MOD_ID,
      logPath,
      fence: { at: aiRefusedRes.boundTo.deployedAt!, boundary: preFenceBoundary },
    });
    assert.ok(postLoadCheck && postLoadCheck.status === 'complete' && postLoadCheck.observed === 1);

    stopCompanion = runSyntheticCompanion((cmd, reqId, boot) => {
      assert.equal(cmd, 'reloadui');
      fs.appendFileSync(logPath, `[Scripts] 311.0 *** aicontext<0x23>: [FORGE-AI-SCRIPT] mod=${MOD_ID} script=order.test hash=222222222222\n`);
      fs.appendFileSync(logPath, lifecycleLine('reload-invoked', { boot, ts: Math.floor(Date.now() / 1000), requestId: reqId, command: cmd }));
      fs.appendFileSync(logPath, bootLine('r_ai_ok', 'phase=begin'));
      fs.appendFileSync(logPath, bootLine('r_ai_ok', 'file=ui/main.lua'));
      fs.appendFileSync(logPath, bootLine('r_ai_ok', 'file=ui/new_panel.lua'));
      fs.appendFileSync(logPath, bootLine('r_ai_ok', 'phase=complete'));
      fs.appendFileSync(logPath, 'AI_OK_BUILD_MARKER\n');
    });
    const completeAiReloadRes = await simulateDeploy(makeAdvisory({ changedCounts: { ...baseCounts, lua: 1 } }), {
      mode: 'ui',
      marker: 'AI_OK_BUILD_MARKER',
    });
    stopCompanion();
    assert.equal(completeAiReloadRes.loaded, true, completeAiReloadRes.detail);
    assert.equal(completeAiReloadRes.status, 'loaded', completeAiReloadRes.detail);
    assert.equal(completeAiReloadRes.aiScriptCheck?.status, 'complete');
    assert.equal(completeAiReloadRes.aiScriptCheck?.observed, 1);
    checks += 1;

    // Negative: invalid AI script witness declaration fails closed with ai-script-check-failed
    manifestFiles['aiscripts/order.test.xml'] = `<aiscript name="order.test" version="2"><init><debug_text text="'[FORGE-AI-SCRIPT] mod=wrong_mod script=order.test hash=222222222222'"/></init></aiscript>`;
    stopCompanion = runSyntheticCompanion((cmd, reqId, boot) => {
      fs.appendFileSync(logPath, lifecycleLine('reload-invoked', { boot, ts: Math.floor(Date.now() / 1000), requestId: reqId, command: cmd }));
      fs.appendFileSync(logPath, bootLine('r_ai_bad', 'phase=begin'));
      fs.appendFileSync(logPath, bootLine('r_ai_bad', 'file=ui/main.lua'));
      fs.appendFileSync(logPath, bootLine('r_ai_bad', 'file=ui/new_panel.lua'));
      fs.appendFileSync(logPath, bootLine('r_ai_bad', 'phase=complete'));
      fs.appendFileSync(logPath, 'AI_BAD_MARKER\n');
    });
    const invalidAiRes = await simulateDeploy(makeAdvisory({ changedCounts: { ...baseCounts, lua: 1 } }), {
      mode: 'ui',
      marker: 'AI_BAD_MARKER',
    });
    stopCompanion();
    assert.equal(invalidAiRes.loaded, false);
    assert.equal(invalidAiRes.status, 'ai-script-check-failed');
    checks += 1;

    console.log(JSON.stringify({ pass: true, checks }));
  } finally {
    const owned = fs.realpathSync.native(root);
    fs.rmSync(owned, { recursive: true, force: true });
  }
}

run().catch(error => {
  console.error(error);
  process.exit(1);
});
