/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure deterministic planning and verification logic for optional post-deploy
 * running-game reload orchestration (#143 Phase 2).
 * Zero `fs`, `fetch`, or mutable state side effects.
 */

import type { DeployReloadAdvisory } from './deployReloadAdvisory';
import {
  emptyAiScriptWitnessSummary,
  type AiScriptWitnessSummary,
} from './aiScriptWitness';

export type DeployGameReloadMode = 'none' | 'auto' | 'md' | 'ui' | 'full';
export type RuntimeReloadCommand = 'refreshmd' | 'reloadui';

export interface DeployGameReloadInputConfig {
  mode: Exclude<DeployGameReloadMode, 'none'>;
  marker: string | null;
  timeoutMs: number;
}

export type ParseDeployGameReloadInputResult =
  | { ok: true; config: DeployGameReloadInputConfig | null }
  | { ok: false; error: string };

export interface DeployGameReloadPlan {
  outcome:
    | 'execute'
    | 'no-op'
    | 'requires-savegame-load'
    | 'requires-full-restart'
    | 'unsupported-command'
    | 'advisory-unavailable';
  commands: RuntimeReloadCommand[];
  unsupportedCommands: string[];
  needsSavegameLoad: boolean;
  needsExtraReloadUiAfterLoad: boolean;
  needsFullRestart: boolean;
  reason: string;
}

export interface DeployGameReloadCommandResult {
  command: RuntimeReloadCommand;
  requestId: string;
  status: 'invocation-observed' | 'failed' | 'timed-out' | 'session-changed' | 'expired' | 'refused';
  receiptId?: string;
  boot?: string;
  ackTs?: number;
  errorCode?: string;
  detail: string;
}

export interface DeployBuildMarkerCheck {
  required: boolean;
  status: 'matched' | 'missing' | 'not-configured';
  expected: string | null;
  matchedLine: string | null;
  matchedAtByte: number | null;
}

export interface DeployStartCheckFileEntry {
  path: string;
  state: 'observed' | 'missing' | 'unconfirmed';
}

export interface DeployStartCheckSummary {
  configured: boolean;
  status:
    | 'complete'
    | 'partial-boot'
    | 'awaiting-completion'
    | 'window-unavailable'
    | 'invalid-manifest'
    | 'not-configured';
  run: string | null;
  registered: number;
  tracked: number;
  observed: number;
  missing: number | null;
  needsReloadUiAfterLoad: boolean;
  advisory: string | null;
  detail?: string;
  files: DeployStartCheckFileEntry[];
}

export type DeployGameReloadStatus =
  | 'preview'
  | 'loaded'
  | 'no-op'
  | 'not-loaded'
  | 'requires-savegame-load'
  | 'requires-full-restart'
  | 'runtime-control-disabled'
  | 'workspace-required'
  | 'unsupported-command'
  | 'partial-reload-unsupported-command'
  | 'advisory-unavailable'
  | 'reload-failed'
  | 'session-changed'
  | 'timed-out'
  | 'marker-missing'
  | 'partial-boot'
  | 'start-check-incomplete'
  | 'start-check-failed'
  | 'ai-script-stale'
  | 'ai-script-check-failed'
  | 'runtime-error';

export interface DeployGameReloadBoundIdentity {
  modId: string;
  contentId: string;
  sourceHash: string | null;
  artifactHash: string | null;
  bindingHash: string | null;
  deployedFingerprint: string | null;
  deployReceiptId: string | null;
  deployedAt: string | null;
  logFenceByte: number | null;
}

export interface DeployGameReloadResult {
  requestedMode: Exclude<DeployGameReloadMode, 'none'>;
  status: DeployGameReloadStatus;
  loaded: boolean;
  runtimeControlEnabled: boolean;
  helperAvailable: boolean;
  plannedCommands: RuntimeReloadCommand[];
  unsupportedCommands: string[];
  needsSavegameLoad: boolean;
  needsExtraReloadUiAfterLoad: boolean;
  needsFullRestart: boolean;
  commands: DeployGameReloadCommandResult[];
  markerCheck: DeployBuildMarkerCheck;
  startCheck: DeployStartCheckSummary;
  aiScriptCheck?: AiScriptWitnessSummary;
  runtimeErrors: { count: number; samples: string[] };
  boundTo: DeployGameReloadBoundIdentity;
  detail: string;
}

const VALID_MODES = new Set<string>(['none', 'auto', 'md', 'ui', 'full']);
const DEFAULT_RELOAD_TIMEOUT_MS = 8000;
const MIN_RELOAD_TIMEOUT_MS = 100;
const MAX_RELOAD_TIMEOUT_MS = 30_000;
const MAX_RELOAD_MARKER_LENGTH = 256;
const MAX_MATCHED_LINE_CHARS = 256;
const UTF8_ENCODER = new TextEncoder();

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).length;
}

function boundedMatchedLine(line: string): string {
  if (line.length <= MAX_MATCHED_LINE_CHARS) return line;
  return `${line.slice(0, MAX_MATCHED_LINE_CHARS - 1)}…`;
}

export function parseDeployGameReloadInput(body: Record<string, unknown>): ParseDeployGameReloadInputResult {
  const { reloadGame, reloadMarker, reloadTimeoutMs } = body;
  if (reloadGame !== undefined && (typeof reloadGame !== 'string' || !VALID_MODES.has(reloadGame))) {
    return { ok: false, error: 'reloadGame must be one of: none, auto, md, ui, full.' };
  }
  const activeMode = reloadGame !== undefined && reloadGame !== 'none'
    ? (reloadGame as Exclude<DeployGameReloadMode, 'none'>)
    : null;

  if (!activeMode) {
    if (reloadMarker !== undefined || reloadTimeoutMs !== undefined) {
      return {
        ok: false,
        error: 'reloadMarker and reloadTimeoutMs require reloadGame to be auto, md, ui, or full.',
      };
    }
    return { ok: true, config: null };
  }

  let normalizedMarker: string | null = null;
  if (reloadMarker !== undefined) {
    if (
      typeof reloadMarker !== 'string'
      || !reloadMarker.trim()
      || reloadMarker.length > MAX_RELOAD_MARKER_LENGTH
      || hasControlCharacters(reloadMarker)
    ) {
      return {
        ok: false,
        error: `reloadMarker must be a non-empty single-line string of at most ${MAX_RELOAD_MARKER_LENGTH} characters without control characters.`,
      };
    }
    normalizedMarker = reloadMarker;
  }

  let timeoutMs = DEFAULT_RELOAD_TIMEOUT_MS;
  if (reloadTimeoutMs !== undefined) {
    if (
      typeof reloadTimeoutMs !== 'number'
      || !Number.isSafeInteger(reloadTimeoutMs)
      || reloadTimeoutMs < MIN_RELOAD_TIMEOUT_MS
      || reloadTimeoutMs > MAX_RELOAD_TIMEOUT_MS
    ) {
      return {
        ok: false,
        error: `reloadTimeoutMs must be a safe integer from ${MIN_RELOAD_TIMEOUT_MS} to ${MAX_RELOAD_TIMEOUT_MS}.`,
      };
    }
    timeoutMs = reloadTimeoutMs;
  }

  return {
    ok: true,
    config: {
      mode: activeMode,
      marker: normalizedMarker,
      timeoutMs,
    },
  };
}

export function planDeployGameReload(
  mode: Exclude<DeployGameReloadMode, 'none'>,
  advisory: DeployReloadAdvisory,
): DeployGameReloadPlan {
  if (advisory.status === 'unavailable') {
    return {
      outcome: 'advisory-unavailable',
      commands: [],
      unsupportedCommands: [],
      needsSavegameLoad: false,
      needsExtraReloadUiAfterLoad: false,
      needsFullRestart: false,
      reason: advisory.detail,
    };
  }

  if (advisory.needsFullRestart) {
    return {
      outcome: 'requires-full-restart',
      commands: [],
      unsupportedCommands: [],
      needsSavegameLoad: advisory.needsSavegameLoad,
      needsExtraReloadUiAfterLoad: advisory.needsExtraReloadUiAfterLoad,
      needsFullRestart: true,
      reason: advisory.summary,
    };
  }

  if (advisory.needsSavegameLoad) {
    return {
      outcome: 'requires-savegame-load',
      commands: [],
      unsupportedCommands: [],
      needsSavegameLoad: true,
      needsExtraReloadUiAfterLoad: advisory.needsExtraReloadUiAfterLoad,
      needsFullRestart: false,
      reason: advisory.summary,
    };
  }

  if (mode === 'auto' && advisory.action === 'none') {
    return {
      outcome: 'no-op',
      commands: [],
      unsupportedCommands: [],
      needsSavegameLoad: false,
      needsExtraReloadUiAfterLoad: false,
      needsFullRestart: false,
      reason: advisory.summary,
    };
  }

  if (mode === 'md') {
    return {
      outcome: 'execute',
      commands: ['refreshmd'],
      unsupportedCommands: [],
      needsSavegameLoad: advisory.needsSavegameLoad,
      needsExtraReloadUiAfterLoad: advisory.needsExtraReloadUiAfterLoad,
      needsFullRestart: false,
      reason: 'Explicit MD hot-reload requested (/refreshmd).',
    };
  }

  if (mode === 'ui') {
    return {
      outcome: 'execute',
      commands: ['reloadui'],
      unsupportedCommands: [],
      needsSavegameLoad: advisory.needsSavegameLoad,
      needsExtraReloadUiAfterLoad: advisory.needsExtraReloadUiAfterLoad,
      needsFullRestart: false,
      reason: advisory.needsExtraReloadUiAfterLoad
        ? 'Explicit UI reload requested (/reloadui, including new ui.xml registration activation).'
        : 'Explicit UI hot-reload requested (/reloadui).',
    };
  }

  if (mode === 'full') {
    return {
      outcome: 'execute',
      commands: ['refreshmd', 'reloadui'],
      unsupportedCommands: [],
      needsSavegameLoad: advisory.needsSavegameLoad,
      needsExtraReloadUiAfterLoad: advisory.needsExtraReloadUiAfterLoad,
      needsFullRestart: false,
      reason: 'Explicit full hot-reload requested (/refreshmd + /reloadui).',
    };
  }

  const commands: RuntimeReloadCommand[] = [];
  const unsupportedCommands: string[] = [];
  for (const rawCommand of advisory.commands) {
    if (rawCommand === '/refreshmd') {
      if (!commands.includes('refreshmd')) commands.push('refreshmd');
    } else if (rawCommand === '/reloadui') {
      if (!commands.includes('reloadui')) commands.push('reloadui');
    } else {
      unsupportedCommands.push(rawCommand);
    }
  }

  if (commands.length === 0 && unsupportedCommands.length > 0) {
    return {
      outcome: 'unsupported-command',
      commands: [],
      unsupportedCommands,
      needsSavegameLoad: false,
      needsExtraReloadUiAfterLoad: advisory.needsExtraReloadUiAfterLoad,
      needsFullRestart: false,
      reason: `Required command(s) not supported by companion hot-reload: ${unsupportedCommands.join(', ')}.`,
    };
  }

  return {
    outcome: 'execute',
    commands,
    unsupportedCommands,
    needsSavegameLoad: false,
    needsExtraReloadUiAfterLoad: advisory.needsExtraReloadUiAfterLoad,
    needsFullRestart: false,
    reason: advisory.summary,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isStructuredMarkerForDeploy(
  line: string,
  modId: string,
  artifactHash: string | null,
  deployedFingerprint: string | null,
): boolean {
  if (!/\[?FORGE-(?:BUILD|DEPLOY)-MARKER\]?/i.test(line)) return false;
  const modPattern = new RegExp(`(?:^|[^a-z0-9_.-])${escapeRegExp(modId)}(?=$|[^a-z0-9_.-])`, 'i');
  if (!modPattern.test(line)) return false;
  const prefixes = [artifactHash, deployedFingerprint]
    .filter((value): value is string => typeof value === 'string' && value.length >= 12)
    .map(value => value.slice(0, 12).toLowerCase());
  if (prefixes.length === 0) return false;
  const lower = line.toLowerCase();
  return prefixes.some(prefix => lower.includes(prefix));
}

export function matchBuildMarkerInLogSlice(
  sliceText: string,
  sliceStartByte: number,
  options: {
    modId: string;
    reloadMarker: string | null;
    artifactHash: string | null;
    deployedFingerprint: string | null;
  },
): DeployBuildMarkerCheck {
  const { modId, reloadMarker, artifactHash, deployedFingerprint } = options;
  const required = reloadMarker !== null;
  let cursor = 0;
  let byteOffset = sliceStartByte;
  let lastMatchedLine: string | null = null;
  let lastMatchedByte: number | null = null;

  while (cursor < sliceText.length) {
    const newlineIdx = sliceText.indexOf('\n', cursor);
    const rawLineEnd = newlineIdx === -1 ? sliceText.length : newlineIdx + 1;
    const rawSegment = sliceText.slice(cursor, rawLineEnd);
    const cleanLine = rawSegment.replace(/\r?\n$/, '');

    const matched = reloadMarker !== null
      ? cleanLine.includes(reloadMarker)
      : isStructuredMarkerForDeploy(cleanLine, modId, artifactHash, deployedFingerprint);

    if (matched) {
      lastMatchedLine = boundedMatchedLine(cleanLine);
      lastMatchedByte = byteOffset;
    }

    byteOffset += utf8ByteLength(rawSegment);
    cursor = rawLineEnd;
  }

  if (lastMatchedLine !== null && lastMatchedByte !== null) {
    return {
      required,
      status: 'matched',
      expected: reloadMarker,
      matchedLine: lastMatchedLine,
      matchedAtByte: lastMatchedByte,
    };
  }

  return {
    required,
    status: required ? 'missing' : 'not-configured',
    expected: reloadMarker,
    matchedLine: null,
    matchedAtByte: null,
  };
}

export function emptyStartCheck(): DeployStartCheckSummary {
  return {
    configured: false,
    status: 'not-configured',
    run: null,
    registered: 0,
    tracked: 0,
    observed: 0,
    missing: null,
    needsReloadUiAfterLoad: false,
    advisory: null,
    files: [],
  };
}

export function normalizeStartCheck(luaBootCoverage: unknown): DeployStartCheckSummary {
  if (!luaBootCoverage || typeof luaBootCoverage !== 'object') {
    return emptyStartCheck();
  }
  const raw = luaBootCoverage as Record<string, unknown>;
  if (raw.status === 'invalid-manifest') {
    return {
      configured: true,
      status: 'invalid-manifest',
      run: null,
      registered: 0,
      tracked: 0,
      observed: 0,
      missing: null,
      needsReloadUiAfterLoad: false,
      advisory: null,
      detail: typeof raw.detail === 'string' ? raw.detail : 'Invalid forge-lua-boot.json manifest.',
      files: [],
    };
  }

  const files: DeployStartCheckFileEntry[] = Array.isArray(raw.files)
    ? raw.files
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item): DeployStartCheckFileEntry => {
          const state: DeployStartCheckFileEntry['state'] =
            item.state === 'observed' || item.state === 'missing' || item.state === 'unconfirmed'
              ? item.state
              : 'unconfirmed';
          return {
            path: typeof item.path === 'string' ? item.path : '',
            state,
          };
        })
        .filter(item => item.path.length > 0)
    : [];

  const registered = typeof raw.registered === 'number' ? raw.registered : files.length;
  const tracked = typeof raw.tracked === 'number' ? raw.tracked : files.length;
  const observed = typeof raw.observed === 'number' ? raw.observed : 0;
  const missing = typeof raw.missing === 'number' ? raw.missing : null;
  const needsReloadUiAfterLoad = raw.needsReloadUiAfterLoad === true;
  const advisory = typeof raw.advisory === 'string' ? raw.advisory : null;
  const detail = typeof raw.detail === 'string' ? raw.detail : undefined;
  const run = typeof raw.run === 'string' ? raw.run : null;

  if (raw.status === 'complete') {
    const partial = (missing !== null && missing > 0) || observed < tracked;
    return {
      configured: true,
      status: partial ? 'partial-boot' : 'complete',
      run,
      registered,
      tracked,
      observed,
      missing,
      needsReloadUiAfterLoad,
      advisory,
      ...(detail ? { detail } : {}),
      files,
    };
  }

  if (raw.status === 'awaiting-completion' || raw.status === 'window-unavailable') {
    return {
      configured: true,
      status: raw.status,
      run,
      registered,
      tracked,
      observed,
      missing,
      needsReloadUiAfterLoad,
      advisory,
      ...(detail ? { detail } : {}),
      files,
    };
  }

  return emptyStartCheck();
}

export function deriveDeployGameReloadOutcome(input: {
  plan: DeployGameReloadPlan;
  commands: readonly DeployGameReloadCommandResult[];
  markerCheck: DeployBuildMarkerCheck;
  startCheck: DeployStartCheckSummary;
  aiScriptCheck?: AiScriptWitnessSummary;
  runtimeErrors: { count: number; samples: readonly string[] };
}): { status: DeployGameReloadStatus; loaded: boolean; detail: string } {
  const { plan, commands, markerCheck, startCheck, runtimeErrors } = input;
  const aiScriptCheck = input.aiScriptCheck ?? emptyAiScriptWitnessSummary();

  if (plan.outcome === 'requires-full-restart' || plan.needsFullRestart) {
    return {
      status: 'requires-full-restart',
      loaded: false,
      detail: plan.reason,
    };
  }

  if (plan.outcome === 'requires-savegame-load' || plan.needsSavegameLoad) {
    return {
      status: 'requires-savegame-load',
      loaded: false,
      detail: plan.reason,
    };
  }

  const failedCmd = commands.find(cmd => cmd.status === 'failed' || cmd.status === 'refused' || cmd.status === 'expired');
  if (failedCmd) {
    return {
      status: 'reload-failed',
      loaded: false,
      detail: `Reload command /${failedCmd.command} ended with '${failedCmd.status}': ${failedCmd.detail}`,
    };
  }

  const sessionChangedCmd = commands.find(cmd => cmd.status === 'session-changed');
  if (sessionChangedCmd) {
    return {
      status: 'session-changed',
      loaded: false,
      detail: `X4 save session changed while running /${sessionChangedCmd.command}; reload verification could not be completed.`,
    };
  }

  const timedOutCmd = commands.find(cmd => cmd.status === 'timed-out');
  if (timedOutCmd) {
    return {
      status: 'timed-out',
      loaded: false,
      detail: `Timed out waiting for companion invocation ack on /${timedOutCmd.command}.`,
    };
  }

  if (plan.unsupportedCommands.length > 0) {
    return {
      status: 'partial-reload-unsupported-command',
      loaded: false,
      detail: `Executed [${commands.map(c => `/${c.command}`).join(', ')}], but companion does not support [${plan.unsupportedCommands.join(', ')}].`,
    };
  }

  if (runtimeErrors.count > 0) {
    return {
      status: 'runtime-error',
      loaded: false,
      detail: `Observed ${runtimeErrors.count} owned X4 runtime error(s) after reload: ${runtimeErrors.samples[0] ?? 'check runtime debugger'}.`,
    };
  }

  if (startCheck.configured && startCheck.status === 'invalid-manifest') {
    return {
      status: 'start-check-failed',
      loaded: false,
      detail: startCheck.detail || 'Lua boot start-check manifest is invalid.',
    };
  }

  if (startCheck.configured && startCheck.status === 'partial-boot') {
    return {
      status: 'partial-boot',
      loaded: false,
      detail: startCheck.advisory
        || `Partial Lua boot (${startCheck.observed}/${startCheck.tracked} observed); needs /reloadui after the load.`,
    };
  }

  const luaStartCheckRequired = commands.some(cmd => cmd.command === 'reloadui');
  if (luaStartCheckRequired && startCheck.configured && startCheck.status !== 'complete') {
    return {
      status: 'start-check-incomplete',
      loaded: false,
      detail: `Lua start check (${startCheck.observed}/${startCheck.tracked}) did not finish (${startCheck.status}).`,
    };
  }

  if (aiScriptCheck.configured && aiScriptCheck.status === 'invalid-witness') {
    return {
      status: 'ai-script-check-failed',
      loaded: false,
      detail: aiScriptCheck.detail || 'AI script execution witness declaration is invalid.',
    };
  }

  if (aiScriptCheck.configured && aiScriptCheck.status === 'stale-witness') {
    return {
      status: 'ai-script-stale',
      loaded: false,
      detail: aiScriptCheck.advisory
        || `Stale AI script execution witness detected (${aiScriptCheck.stale}/${aiScriptCheck.tracked}); save and load that save so X4 loads the deployed aiscripts/.`,
    };
  }

  if (markerCheck.required && markerCheck.status !== 'matched') {
    return {
      status: 'marker-missing',
      loaded: false,
      detail: `Expected build marker "${markerCheck.expected}" was not observed in post-deploy X4 debug log output.`,
    };
  }

  if (plan.outcome === 'no-op') {
    const aiNote = aiScriptCheck.configured
      ? ` AI witness: ${aiScriptCheck.observed}/${aiScriptCheck.tracked} (${aiScriptCheck.status}).`
      : '';
    return {
      status: 'no-op',
      loaded: true,
      detail: `${plan.reason}${aiNote}`,
    };
  }

  const parts = [`Executed ${commands.map(c => `/${c.command}`).join(' + ')}`];
  if (markerCheck.status === 'matched') {
    parts.push(markerCheck.required ? 'build marker matched' : 'structured deploy marker matched');
  }
  if (startCheck.configured) {
    if (luaStartCheckRequired || startCheck.status === 'complete') {
      parts.push(`start check ${startCheck.observed}/${startCheck.tracked} files observed`);
    } else {
      parts.push('Lua start check skipped (no /reloadui)');
    }
  }
  if (aiScriptCheck.configured) {
    parts.push(`AI witness ${aiScriptCheck.observed}/${aiScriptCheck.tracked} (${aiScriptCheck.status})`);
  }
  parts.push('0 post-deploy runtime errors');

  return {
    status: 'loaded',
    loaded: true,
    detail: `${parts.join('; ')}.`,
  };
}
