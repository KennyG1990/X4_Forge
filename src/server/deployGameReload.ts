/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Server orchestrator for optional post-deploy running-game reload,
 * build marker readback, and Lua boot start-check verification (#143 Phase 2).
 * Uses read-only filesystem inspection only; reload requests delegate strictly
 * to the receipt-bound RuntimeControl outbox.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  emptyAiScriptWitnessSummary,
  normalizeAiScriptWitness,
  type AiScriptWitnessSummary,
} from '../lib/aiScriptWitness';
import {
  deriveDeployGameReloadOutcome,
  emptyStartCheck,
  matchBuildMarkerInLogSlice,
  normalizeStartCheck,
  planDeployGameReload,
  type DeployBuildMarkerCheck,
  type DeployGameReloadBoundIdentity,
  type DeployGameReloadCommandResult,
  type DeployGameReloadInputConfig,
  type DeployGameReloadResult,
  type DeployGameReloadStatus,
  type RuntimeReloadCommand,
} from '../lib/deployGameReload';
import type { DeployReloadAdvisory } from '../lib/deployReloadAdvisory';
import type { AcceptancePrincipal } from './findingAcceptance';
import type { RuntimeDebuggerAdapterResult } from './runtimeDebuggerAdapter';

const DEFAULT_LOG_SLICE_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 100;
const MAX_HELPER_WAIT_MS = 4500;

export type AddressedRuntimeBrief = RuntimeDebuggerAdapterResult['payload'] & {
  luaBootCoverage?: unknown;
  aiScriptWitness?: unknown;
};

export interface RuntimeControlSubjectInput {
  workspaceId: string;
  head: string;
  modId: string;
  payload: RuntimeDebuggerAdapterResult['payload'];
}

export interface RuntimeControlStatusSnapshot {
  enabled: boolean;
  helperAvailable: boolean;
  request: {
    requestId: string;
    command: RuntimeReloadCommand;
    boot: string;
    sessionId: string;
    expires: number;
    queuedAt: number;
    receiptId: string;
    status: string;
  } | null;
}

export function readPostFenceLogSlice(
  logPath: string,
  fenceByteOffset: number | null,
  deployedAtIso?: string | null,
  maxBytes = DEFAULT_LOG_SLICE_MAX_BYTES,
): { text: string; startByte: number; endByte: number } | null {
  if (!logPath) return null;
  let fd: number | undefined;
  try {
    fd = fs.openSync(logPath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;

    let effectiveStart: number;
    if (fenceByteOffset !== null && Number.isSafeInteger(fenceByteOffset) && fenceByteOffset >= 0) {
      effectiveStart = stat.size >= fenceByteOffset ? fenceByteOffset : 0;
    } else if (deployedAtIso) {
      const deployedAtMs = Date.parse(deployedAtIso);
      if (!Number.isFinite(deployedAtMs) || stat.birthtimeMs < deployedAtMs) {
        return { text: '', startByte: stat.size, endByte: stat.size };
      }
      effectiveStart = 0;
    } else {
      return { text: '', startByte: stat.size, endByte: stat.size };
    }

    if (stat.size <= effectiveStart) {
      return { text: '', startByte: effectiveStart, endByte: stat.size };
    }

    const available = stat.size - effectiveStart;
    const readStart = available > maxBytes ? stat.size - maxBytes : effectiveStart;
    const length = stat.size - readStart;
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const chunk = fs.readSync(fd, buffer, offset, length - offset, readStart + offset);
      if (chunk <= 0) break;
      offset += chunk;
    }
    return {
      text: buffer.subarray(0, offset).toString('utf8'),
      startByte: readStart,
      endByte: readStart + offset,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* close best-effort */ }
    }
  }
}

export function previewDeployGameReload(args: {
  config: DeployGameReloadInputConfig;
  advisory: DeployReloadAdvisory;
  boundTo: DeployGameReloadBoundIdentity;
  hasWorkspace: boolean;
  runtimeControlEnabled: boolean;
  helperAvailable: boolean;
}): DeployGameReloadResult {
  const { config, advisory, boundTo, hasWorkspace, runtimeControlEnabled, helperAvailable } = args;
  const plan = planDeployGameReload(config.mode, advisory);

  let status: DeployGameReloadStatus = 'preview';
  let detail = `Dry-run preview: ${plan.reason}`;

  if (plan.outcome === 'advisory-unavailable') {
    status = 'advisory-unavailable';
    detail = plan.reason;
  } else if (plan.outcome === 'requires-full-restart') {
    status = 'requires-full-restart';
    detail = plan.reason;
  } else if (plan.outcome === 'requires-savegame-load') {
    status = 'requires-savegame-load';
    detail = plan.reason;
  } else if (plan.outcome === 'unsupported-command') {
    status = 'unsupported-command';
    detail = plan.reason;
  } else if (!hasWorkspace) {
    status = 'workspace-required';
    detail = 'Addressed workspaceId (x-workspace-id) is required for runtime-control reload execution.';
  } else if (plan.outcome === 'execute' && !runtimeControlEnabled) {
    status = 'runtime-control-disabled';
    detail = 'Runtime control is disabled on this Forge instance.';
  } else if (plan.outcome === 'execute' && !helperAvailable) {
    detail = `Preview ready (${plan.commands.map(c => `/${c}`).join(' + ')}). Companion heartbeat not currently active.`;
  }

  return {
    requestedMode: config.mode,
    status,
    loaded: false,
    runtimeControlEnabled,
    helperAvailable,
    plannedCommands: plan.commands,
    unsupportedCommands: plan.unsupportedCommands,
    needsSavegameLoad: plan.needsSavegameLoad,
    needsExtraReloadUiAfterLoad: plan.needsExtraReloadUiAfterLoad,
    needsFullRestart: plan.needsFullRestart,
    commands: [],
    markerCheck: {
      required: config.marker !== null,
      status: config.marker !== null ? 'missing' : 'not-configured',
      expected: config.marker,
      matchedLine: null,
      matchedAtByte: null,
    },
    startCheck: emptyStartCheck(),
    aiScriptCheck: emptyAiScriptWitnessSummary(),
    runtimeErrors: { count: 0, samples: [] },
    boundTo,
    detail,
  };
}

function deterministicReloadRequestId(
  boundTo: DeployGameReloadBoundIdentity,
  command: RuntimeReloadCommand,
): string {
  return crypto
    .createHash('sha256')
    .update([
      'deploy-reload-v1',
      boundTo.deployReceiptId || boundTo.deployedFingerprint || boundTo.artifactHash || boundTo.modId,
      command,
    ].join('|'))
    .digest('hex')
    .slice(0, 32);
}

function summarizeRuntimeErrors(brief: AddressedRuntimeBrief | null): { count: number; samples: string[] } {
  if (!brief) return { count: 0, samples: [] };
  const currentErrors = (brief.incidents || []).filter(incident =>
    (incident as { sessionCurrent?: boolean }).sessionCurrent !== false
    && incident.severity === 'error'
    && incident.isEngineFailure !== false);
  const verdictCount = brief.verdict?.currentSession ? Math.max(0, brief.verdict.errorCount || 0) : 0;
  const count = Math.max(verdictCount, currentErrors.length);
  const samples = currentErrors
    .slice(0, 5)
    .map(incident => String(incident.samples?.[0]?.text || incident.evidence?.[0] || incident.key || 'runtime error'));
  return { count, samples };
}

function findAckEvent(brief: AddressedRuntimeBrief, requestId: string) {
  const events = brief.lifecycle?.events || [];
  return [...events]
    .reverse()
    .find(event => event.current && event.requestId === requestId && ['reload-invoked', 'reload-failed'].includes(event.event));
}

function latestHelperStatus(brief: AddressedRuntimeBrief) {
  const events = brief.lifecycle?.events || [];
  return events
    .filter(event => event.current && (event.event === 'helper-ready' || event.event === 'helper-unavailable'))
    .at(-1);
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function executeDeployGameReload(args: {
  config: DeployGameReloadInputConfig;
  advisory: DeployReloadAdvisory;
  boundTo: DeployGameReloadBoundIdentity;
  workspaceId: string | null;
  workspaceHead: string | null;
  runtimeControlEnabled: boolean;
  getSelectedLogPath: () => string;
  readBrief: () => AddressedRuntimeBrief;
  getControlStatus: (subject: RuntimeControlSubjectInput) => RuntimeControlStatusSnapshot;
  requestReload: (
    subject: RuntimeControlSubjectInput,
    input: Record<string, unknown>,
    principal: AcceptancePrincipal,
  ) => RuntimeControlStatusSnapshot & { authorizationReceipt?: { id: string } };
  principal: AcceptancePrincipal;
  isAborted?: () => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
}): Promise<DeployGameReloadResult> {
  const {
    config,
    advisory,
    boundTo,
    workspaceId,
    workspaceHead,
    runtimeControlEnabled,
    getSelectedLogPath,
    readBrief,
    getControlStatus,
    requestReload,
    principal,
    isAborted = () => false,
    now = Date.now,
    sleep = defaultSleep,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  } = args;

  const plan = planDeployGameReload(config.mode, advisory);
  const emptyMarker: DeployBuildMarkerCheck = {
    required: config.marker !== null,
    status: config.marker !== null ? 'missing' : 'not-configured',
    expected: config.marker,
    matchedLine: null,
    matchedAtByte: null,
  };

  const makeEarlyResult = (
    status: DeployGameReloadStatus,
    detail: string,
    opts: {
      helperAvailable?: boolean;
      commands?: DeployGameReloadCommandResult[];
      markerCheck?: DeployBuildMarkerCheck;
      startCheck?: ReturnType<typeof emptyStartCheck>;
      aiScriptCheck?: AiScriptWitnessSummary;
      runtimeErrors?: { count: number; samples: string[] };
    } = {},
  ): DeployGameReloadResult => ({
    requestedMode: config.mode,
    status,
    loaded: false,
    runtimeControlEnabled,
    helperAvailable: opts.helperAvailable ?? false,
    plannedCommands: plan.commands,
    unsupportedCommands: plan.unsupportedCommands,
    needsSavegameLoad: plan.needsSavegameLoad,
    needsExtraReloadUiAfterLoad: plan.needsExtraReloadUiAfterLoad,
    needsFullRestart: plan.needsFullRestart,
    commands: opts.commands ?? [],
    markerCheck: opts.markerCheck ?? emptyMarker,
    startCheck: opts.startCheck ?? emptyStartCheck(),
    aiScriptCheck: opts.aiScriptCheck ?? emptyAiScriptWitnessSummary(),
    runtimeErrors: opts.runtimeErrors ?? { count: 0, samples: [] },
    boundTo,
    detail,
  });

  if (plan.outcome === 'advisory-unavailable') {
    return makeEarlyResult('advisory-unavailable', plan.reason);
  }
  if (plan.outcome === 'requires-full-restart') {
    return makeEarlyResult('requires-full-restart', plan.reason);
  }
  if (plan.outcome === 'requires-savegame-load') {
    return makeEarlyResult('requires-savegame-load', plan.reason);
  }
  if (plan.outcome === 'unsupported-command') {
    return makeEarlyResult('unsupported-command', plan.reason);
  }

  if (!workspaceId || !workspaceHead) {
    return makeEarlyResult(
      'workspace-required',
      'Deployed bytes confirmed, but reloadGame requires an addressed workspaceId (x-workspace-id) to authorize RuntimeControl.',
    );
  }

  if (plan.outcome === 'execute' && !runtimeControlEnabled) {
    return makeEarlyResult(
      'runtime-control-disabled',
      'Deployed bytes confirmed, but RuntimeControl is disabled on this Forge instance.',
    );
  }

  const deadline = now() + config.timeoutMs;
  const makeSubject = (brief: AddressedRuntimeBrief): RuntimeControlSubjectInput => ({
    workspaceId,
    head: workspaceHead,
    modId: boundTo.modId,
    payload: brief,
  });

  let latestBrief = readBrief();
  let helperAvailable = getControlStatus(makeSubject(latestBrief)).helperAvailable;
  const commands: DeployGameReloadCommandResult[] = [];

  if (plan.outcome === 'execute') {
    const selectedLogPath = getSelectedLogPath();
    if (!selectedLogPath) {
      return makeEarlyResult(
        'not-loaded',
        'No readable X4 debug log was found (game closed or logging disabled); no reload command was sent.',
      );
    }

    const helperWaitDeadline = Math.min(deadline, now() + Math.min(config.timeoutMs, MAX_HELPER_WAIT_MS));
    while (!helperAvailable && !isAborted() && now() < helperWaitDeadline) {
      const latestHelper = latestHelperStatus(latestBrief);
      if (latestHelper?.event === 'helper-unavailable' && latestBrief.logRead?.state === 'caught-up') {
        break;
      }
      await sleep(Math.min(pollIntervalMs, Math.max(10, helperWaitDeadline - now())));
      if (isAborted()) break;
      latestBrief = readBrief();
      helperAvailable = getControlStatus(makeSubject(latestBrief)).helperAvailable;
    }

    if (!helperAvailable) {
      const startCheck = normalizeStartCheck(latestBrief.luaBootCoverage);
      const aiScriptCheck = normalizeAiScriptWitness(latestBrief.aiScriptWitness);
      const runtimeErrors = summarizeRuntimeErrors(latestBrief);
      return makeEarlyResult(
        'not-loaded',
        'No active X4 runtime companion heartbeat observed (game closed, paused without save, or companion not registered); reload not issued.',
        { helperAvailable: false, startCheck, aiScriptCheck, runtimeErrors },
      );
    }

    for (let index = 0; index < plan.commands.length; index++) {
      const command = plan.commands[index];
      const requestId = deterministicReloadRequestId(boundTo, command);

      if (index > 0) {
        while (!helperAvailable && !isAborted() && now() < deadline) {
          const latestHelper = latestHelperStatus(latestBrief);
          if (latestHelper?.event === 'helper-unavailable' && latestBrief.logRead?.state === 'caught-up') {
            break;
          }
          await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - now())));
          if (isAborted()) break;
          latestBrief = readBrief();
          helperAvailable = getControlStatus(makeSubject(latestBrief)).helperAvailable;
        }
      }

      let requested: (RuntimeControlStatusSnapshot & { authorizationReceipt?: { id: string } }) | undefined;
      try {
        requested = requestReload(
          makeSubject(latestBrief),
          {
            requestId,
            command,
            expectedModId: boundTo.modId,
            expectedWorkspaceHash: workspaceHead,
            expectedSessionId: latestBrief.session.sessionId || '',
            reason: `Post-deploy ${config.mode} verification for ${boundTo.modId}`,
          },
          principal,
        );
      } catch (error) {
        const err = error as { code?: string; message?: string };
        commands.push({
          command,
          requestId,
          status: 'refused',
          errorCode: err.code || 'RUNTIME_CONTROL_FAILED',
          detail: err.message || 'Reload request refused.',
        });
        break;
      }

      const receiptId = requested.authorizationReceipt?.id ?? requested.request?.receiptId;
      let terminalStatus: DeployGameReloadCommandResult['status'] | null = null;
      let terminalDetail = '';
      let ackBoot: string | undefined;
      let ackTs: number | undefined;

      const checkCmdState = (snap: RuntimeControlStatusSnapshot, brief: AddressedRuntimeBrief) => {
        const reqState = snap.request?.requestId === requestId ? snap.request.status : undefined;
        if (reqState === 'invocation-observed') {
          const ack = findAckEvent(brief, requestId);
          ackBoot = ack?.boot;
          ackTs = ack?.ts;
          terminalStatus = 'invocation-observed';
          terminalDetail = `Companion reported ExecuteDebugCommand("${command}") invocation.`;
          return true;
        }
        if (reqState === 'failed') {
          terminalStatus = 'failed';
          terminalDetail = `Companion reported reload failure for /${command}.`;
          return true;
        }
        if (reqState === 'session-changed') {
          terminalStatus = 'session-changed';
          terminalDetail = `X4 save session changed while awaiting /${command}.`;
          return true;
        }
        if (reqState === 'expired') {
          terminalStatus = 'expired';
          terminalDetail = `Authorization window expired before /${command} was invoked.`;
          return true;
        }
        return false;
      };

      checkCmdState(requested, latestBrief);

      while (!terminalStatus && !isAborted() && now() < deadline) {
        await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - now())));
        if (isAborted()) break;
        latestBrief = readBrief();
        const ctrl = getControlStatus(makeSubject(latestBrief));
        helperAvailable = ctrl.helperAvailable;
        checkCmdState(ctrl, latestBrief);
      }

      if (!terminalStatus) {
        commands.push({
          command,
          requestId,
          status: 'timed-out',
          ...(receiptId ? { receiptId } : {}),
          detail: `Timed out waiting for companion /${command} acknowledgement.`,
        });
        break;
      }

      commands.push({
        command,
        requestId,
        status: terminalStatus,
        ...(receiptId ? { receiptId } : {}),
        ...(ackBoot ? { boot: ackBoot } : {}),
        ...(ackTs !== undefined ? { ackTs } : {}),
        detail: terminalDetail,
      });

      if (terminalStatus !== 'invocation-observed') {
        break;
      }
    }
  }

  let runtimeErrors = summarizeRuntimeErrors(latestBrief);
  let startCheck = normalizeStartCheck(latestBrief.luaBootCoverage);
  let aiScriptCheck = normalizeAiScriptWitness(latestBrief.aiScriptWitness);
  const evaluateMarker = () => {
    const logPath = getSelectedLogPath();
    const slice = readPostFenceLogSlice(logPath, boundTo.logFenceByte, boundTo.deployedAt);
    if (!slice) return emptyMarker;
    return matchBuildMarkerInLogSlice(slice.text, slice.startByte, {
      modId: boundTo.modId,
      reloadMarker: config.marker,
      artifactHash: boundTo.artifactHash,
      deployedFingerprint: boundTo.deployedFingerprint,
    });
  };
  let markerCheck = evaluateMarker();

  const commandsAllAcked = commands.every(cmd => cmd.status === 'invocation-observed');
  const luaStartCheckRequired = commands.some(cmd => cmd.command === 'reloadui');
  if (commandsAllAcked && plan.outcome === 'execute') {
    const isSettled = () =>
      runtimeErrors.count > 0
      || startCheck.status === 'invalid-manifest'
      || startCheck.status === 'partial-boot'
      || aiScriptCheck.status === 'invalid-witness'
      || aiScriptCheck.status === 'stale-witness'
      || (latestBrief.logRead?.state === 'caught-up'
        && (!markerCheck.required || markerCheck.status === 'matched')
        && (!luaStartCheckRequired || !startCheck.configured || startCheck.status === 'complete'));

    while (!isSettled() && !isAborted() && now() < deadline) {
      await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - now())));
      if (isAborted()) break;
      latestBrief = readBrief();
      helperAvailable = getControlStatus(makeSubject(latestBrief)).helperAvailable;
      runtimeErrors = summarizeRuntimeErrors(latestBrief);
      startCheck = normalizeStartCheck(latestBrief.luaBootCoverage);
      aiScriptCheck = normalizeAiScriptWitness(latestBrief.aiScriptWitness);
      markerCheck = evaluateMarker();
    }
  }

  const verdict = deriveDeployGameReloadOutcome({
    plan,
    commands,
    markerCheck,
    startCheck,
    aiScriptCheck,
    runtimeErrors,
  });

  return {
    requestedMode: config.mode,
    status: verdict.status,
    loaded: verdict.loaded,
    runtimeControlEnabled,
    helperAvailable,
    plannedCommands: plan.commands,
    unsupportedCommands: plan.unsupportedCommands,
    needsSavegameLoad: plan.needsSavegameLoad,
    needsExtraReloadUiAfterLoad: plan.needsExtraReloadUiAfterLoad,
    needsFullRestart: plan.needsFullRestart,
    commands,
    markerCheck,
    startCheck,
    aiScriptCheck,
    runtimeErrors,
    boundTo,
    detail: verdict.detail,
  };
}
