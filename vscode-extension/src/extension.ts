/**
 * X4 Forge Studio — VS Code extension controller (proof-of-concept, B41).
 *
 * Thin shell over the EXISTING Forge product: the React app is rendered in a webview
 * (full-bleed iframe to a loopback origin) and the EXISTING Express backend runs as a
 * managed sidecar (dist/server.cjs, NODE_ENV=production) on a dynamically selected
 * loopback port with a per-session bearer token. No core Forge code is imported here
 * and an optional owned IPC channel reports native performance without requiring the shell.
 *
 * Ownership rules (deliberate):
 *  - ATTACH-FIRST: if an already-running Forge answers the agent-schema probe at
 *    x4forge.attachUrl, we attach and NEVER manage (or kill) that process.
 *  - We only ever stop a backend we spawned ourselves.
 *  - Sidecar state (X4_STATE_DIR) defaults to the extension's global storage — never
 *    inside the installed extension (updates wipe it) and never the live checkout's
 *    .studio-state unless the user explicitly configures it.
 */

import { createEvidencePack, showFactionMatrix } from "./supportCommands";
import * as vscode from "vscode";
import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as os from "node:os";
import { performance as nativePerformanceClock, monitorEventLoopDelay } from "node:perf_hooks";
import { createNativePerformance } from "./nativePerformance";
import { createNativePerformanceHost } from "./nativePerformanceHost";
import type { NativeOperationId, NativeWireBinding } from "../../shared/nativePerformanceProtocol";
import type { ForgePerformanceOutcome } from "../../shared/forgePerformance";
import { isNativePerformanceRetirementNotice, type NativePerformanceEndpoint } from "../../shared/nativePerformanceChannel";
import { createDiagnosticRangeMapper, filterProblemsFindings, mapFlatFindings, type FlatFinding } from "./diagnosticsMap";
import { buildXmlAssociations, listModFolders, writeRecommendations, writeXmlAssociations } from "./modFolder";
import { atomicWriteFile, replaceFileSetAtomically } from "./durableWrite";
import { xmlCursorContext } from "./langContext";
import { MAX_EDITOR_ORDER_BYTES, MAX_EDITOR_ORDER_FILES, parseEditorOrderFiles } from "../../shared/referenceEditorOrders";
import {
  isAiScriptCallCandidate, mdCallScriptHeader, readMdCallHelpRequest, resolveMdCallHelp, type AiScriptCallHelp, type MdCallHelpMode,
} from "./langCallHelp";
import { isScriptExpressionRole, type ScriptAttributeType } from "../../shared/scriptExpressionRole";
import { registerX4IdeFeaturesHost } from "./x4IdeFeaturesHost";
import {
  MAX_MD_DEFINITION_SOURCE, readMdDefinitionDocument, resolveMdDefinition, resolveMdReferences,
  type MdDefinitionDocument,
} from "./langNav";
import {
  PATTERN_COMMAND_DOMAINS,
  buildPatternRecordPayload,
  defaultIntentSignature,
  inferPatternDomainFromEditor,
  slugifyPatternId,
  type PatternCommandDomain,
} from "./patternLibraryCommand";
import { registerMdRenameCommand } from "./mdRenameHost";
import { registerPropertyCorrection, type PropertyCorrectionAccess, type PropertyCorrectionValidation } from "./propertyCorrectionHost";
import { registerWorkspaceScriptSymbols } from "./workspaceScriptSymbolsHost";
import {
  provideAuthoredAiScriptCallHelp, provideAuthoredAiScriptDefinition, provideAuthoredAiScriptReferences,
} from "./aiScriptDefinitionHost";
import type { AiScriptLocation } from "./aiScriptNavigation";
import { detectIdeCapabilities, formatIdeCapabilityReport } from "./capabilities";
import { PanelBackendBinding, SharedBackendEnsure } from "./panelBinding";
import { checkOwnedBackendLiveness, hasForgeSchemaIdentity } from "./backendLiveness";
import {
  checkNativeDiagnosticSource,
  copyVerifiedReleaseArtifact,
  inspectNativeWorkshopTool,
  parseNativeEditorRequest,
  resolveExternalUrlLaunch,
  resolveNativeEditorFile,
  resolveSteamTerminalRoot,
  resolveVerifiedReleaseArtifact,
  type NativeNodeSelectionRequest,
  type NativeNodeSelectionResult,
  type NativeReleaseRequest,
  type NativeReleaseResult,
} from "./nativeEditorBridge";
import {
  createdAgentKeyMatchesRequestedAuthority,
  type AgentKeyWorkspaceBinding,
  type RequestedAgentKeyAuthority,
} from "../../shared/agentKeyCreationContract";
import {
  ACTION_OPERATION_ID_HEADER,
  createActionOperationId,
} from "../../shared/actionOperationId";
import {
  workspaceAuthorityHeaders,
  workspaceAuthorityResponseAcceptable,
} from "./workspaceAuthorityHeaders";
import {
  MCP_METADATA_STORAGE_KEY,
  MCP_PROVIDER_ID,
  MCP_SECRET_STORAGE_KEY,
  buildManualMcpConfigFallback,
  computeIdeWorkspaceSignature,
  createMcpRegistrationLifecycle,
  detectHostMcpProviderApi,
  redactMcpSecrets,
  type McpAllowedScope,
  type McpAllowedTtl,
  type McpRegistrationMetadataV1,
} from "./mcpRegistrationLifecycle";
import { createDevReloadWatcher, type DevReloadWatcher } from "./devReloadTrigger";

interface BackendHandle {
  baseUrl: string;
  /** true = we spawned it and own its lifecycle; false = attached, hands off. */
  owned: boolean;
  child?: ChildProcess;
  port?: number;
  /** Session token for an OWNED sidecar (attach mode has no credential — by design). */
  token?: string;
  /** Node inspector port when spawned under --inspect (B43); 0 when not debugging. */
  debugPort?: number;
  /** ADR-F5 explicit authority for extension-native API calls. */
  clientId?: string;
  workspaceId?: string;
  workspaceSelection?: number;
  nativeBridge?: ReturnType<ReturnType<typeof createNativePerformanceHost>["attach"]>;
}

let backend: BackendHandle | null = null;
let propertyCorrection: ReturnType<typeof registerPropertyCorrection> | undefined;
let nativePerformanceHost: ReturnType<typeof createNativePerformanceHost> | undefined;
let mcpRegistration: ReturnType<typeof createMcpRegistrationLifecycle> | undefined;
let devReloadWatcher: DevReloadWatcher | undefined;
const nativeBridges = new WeakMap<ChildProcess, ReturnType<ReturnType<typeof createNativePerformanceHost>["attach"]>>();
type NativeFinish = (outcome?: ForgePerformanceOutcome) => void;

/** Telemetry never owns the result, promise or exception of the original operation. */
function beginNativeOperation(id: NativeOperationId): NativeFinish {
  try {
    const finish = nativePerformanceHost?.beginOperation(id);
    if (finish) return outcome => { try { finish(outcome); } catch { /* observer only */ } };
  } catch { /* unavailable observer must not affect modding */ }
  return () => undefined;
}

function initializeNativePerformance(): void {
  // Never overwrite uncertain cleanup during reactivation in the same host VM.
  if (nativePerformanceHost) {
    try {
      const prior = nativePerformanceHost.dispose();
      if (!prior.ok || prior.status.collectionActive || prior.status.collectionCleanupUnconfirmed || prior.status.ownedTimerCount
        || prior.status.failedTimerCount || prior.status.eventLoopDelayMonitoring) return;
    } catch { return; }
  }
  try {
    const producer = createNativePerformance({
      pid: process.pid,
      instanceId: crypto.randomUUID(),
      now: () => nativePerformanceClock.now(),
      wallNow: () => Date.now(),
      resources: {
        pid: () => process.pid,
        cpuUsage: () => process.cpuUsage(),
        memoryUsage: () => process.memoryUsage(),
        uptime: () => process.uptime(),
        logicalCpuCount: () => Math.max(1, os.cpus().length),
        eventLoopUtilization: () => nativePerformanceClock.eventLoopUtilization(),
      },
      timers: {
        set: (callback, delayMs) => setTimeout(callback, delayMs),
        clear: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
      },
      delayHistogram: () => monitorEventLoopDelay({ resolution: 20 }),
    });
    nativePerformanceHost = createNativePerformanceHost({ producer });
  } catch {
    nativePerformanceHost = undefined;
    log("native performance observer unavailable; ordinary Forge remains available");
  }
}

function nativeChildEndpoint(child: ChildProcess, binding: NativeWireBinding): NativePerformanceEndpoint {
  const capturedBinding = { nonce: binding.nonce, epoch: binding.epoch };
  return {
    isConnected: () => child.connected,
    send: (frame, callback) => child.send(frame, callback),
    onMessage: listener => {
      child.on("message", listener);
      return () => { child.removeListener("message", listener); };
    },
    onDisconnect: listener => {
      let listening = true;
      const disconnected = () => {
        if (!listening) return;
        listening = false;
        try { listener(); } catch { /* observer cannot affect the owned backend */ }
      };
      const retired = (raw: unknown) => {
        try {
          if (listening && isNativePerformanceRetirementNotice(raw, capturedBinding)) disconnected();
        } catch { /* unrelated or malformed lifecycle message */ }
      };
      child.on("disconnect", disconnected);
      child.on("message", retired);
      return () => {
        listening = false;
        child.removeListener("disconnect", disconnected);
        child.removeListener("message", retired);
      };
    },
  };
}

function retireNativeChild(child: ChildProcess, reason: string): void {
  try { nativeBridges.get(child)?.retire(reason); } catch { /* telemetry cannot prevent shutdown */ }
  nativeBridges.delete(child);
}

let panel: vscode.WebviewPanel | null = null;
const panelBinding = new PanelBackendBinding();
const backendEnsurer = new SharedBackendEnsure<BackendHandle>();
const studioPanels = new Map<string, vscode.WebviewPanel>();
const studioFrames = new Map<string, { id: string; handle: BackendHandle }>();
let nextStudioPanelKey = 1;
let output: vscode.OutputChannel;
let statusItem: vscode.StatusBarItem;
/** Set while deliberately stopping the sidecar so the exit handler stays quiet. */
let stoppingDeliberately = false;
let backendStopGeneration = 0;
let startingChild: ChildProcess | null = null;
let retiringChild: ChildProcess | null = null;
const stoppingChildren = new WeakSet<ChildProcess>();

function assertBackendStartCurrent(generation: number, child?: ChildProcess): void {
  if (generation !== backendStopGeneration) throw new Error("Forge backend startup was stopped.");
  if (child && (child.exitCode !== null || child.signalCode !== null)) {
    throw new Error(
      `Forge backend exited during startup (code ${child.exitCode ?? child.signalCode}). See "X4 Forge" output for its logs.`,
    );
  }
}

function backendApiHeaders(handle: BackendHandle, json = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (handle.token) headers.Authorization = `Bearer ${handle.token}`;
  if (handle.clientId) headers['x-client-id'] = handle.clientId;
  if (handle.workspaceId) headers['x-workspace-id'] = handle.workspaceId;
  if (json) headers['Content-Type'] = 'application/json';
  return headers;
}

function extensionStrongRandomBytes(byteLength: number): Uint8Array {
  if (typeof crypto.randomBytes !== "function") {
    throw new Error('Strong cryptographic randomness is unavailable for Forge operation identity.');
  }
  return crypto.randomBytes(byteLength);
}

/**
 * Copy one mutation's headers and add caller-owned operation identity when the
 * caller did not explicitly supply it. This helper deliberately does not call
 * fetch so route and method anchors remain visible at every request site.
 */
function freshActionOperationHeaders(existing: HeadersInit): Headers {
  const headers = new Headers(existing);
  if (!headers.has(ACTION_OPERATION_ID_HEADER)) {
    headers.set(ACTION_OPERATION_ID_HEADER, createActionOperationId(extensionStrongRandomBytes));
  }
  return headers;
}

async function bindBackendWorkspace(
  context: vscode.ExtensionContext, handle: BackendHandle, generation: number, exactWorkspaceId?: string,
): Promise<void> {
  if (!handle.owned || !handle.token) return;
  assertBackendStartCurrent(generation, handle.child);
  handle.clientId ||= `client_extension_${process.pid}_${Date.now().toString(36)}`;
  const saved = exactWorkspaceId ?? context.globalState.get<string>('x4forge.workspaceId') ?? '';
  const attempt = async (workspaceId: string) => {
    // Each attempt is a new fetch invocation. The fallback with a changed
    // workspaceId must not share identity with the rejected request.
    const response = await fetch(`${handle.baseUrl}/api/agent/workspaces/bootstrap`, {
      method: 'POST',
      headers: workspaceAuthorityHeaders(
        freshActionOperationHeaders(backendApiHeaders(handle, true)),
        workspaceId,
      ),
      body: JSON.stringify({ clientId: handle.clientId, ...(workspaceId ? { workspaceId } : {}) }),
    });
    return {
      requestedWorkspaceId: workspaceId,
      response,
      body: await response.json() as { workspaceId?: string; code?: string; error?: string },
    };
  };
  let result = await attempt(saved);
  assertBackendStartCurrent(generation, handle.child);
  if (!result.response.ok && saved && ['WORKSPACE_NOT_FOUND', 'WORKSPACE_ID_INVALID'].includes(String(result.body.code || ''))) {
    if (exactWorkspaceId !== undefined) {
      throw new Error("The saved Forge workspace is unavailable. Open Studio to select a workspace.");
    }
    result = await attempt('');
  }
  assertBackendStartCurrent(generation, handle.child);
  if (!workspaceAuthorityResponseAcceptable(result.response.ok, result.requestedWorkspaceId, result.body.workspaceId)) {
    throw new Error(result.body.error || `workspace bootstrap failed (${result.response.status})`);
  }
  const workspaceId = result.body.workspaceId;
  await context.globalState.update('x4forge.workspaceId', workspaceId);
  assertBackendStartCurrent(generation, handle.child);
  handle.workspaceId = workspaceId;
  log(`workspace authority bound: ${workspaceId}`);
  void mcpRegistration?.handleWorkspaceAuthorityChange(workspaceId);
}

function requestManagedSidecarStop(child: ChildProcess): void {
  retireNativeChild(child, "stopped");
  if (child.exitCode !== null || child.signalCode !== null || stoppingChildren.has(child)) return;
  stoppingChildren.add(child);
  retiringChild = child;
  if (child.stdin?.writable) child.stdin.end();
  else child.kill();
  const fallback = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }, 2500);
  fallback.unref();
}

async function awaitManagedSidecarRetirement(generation: number): Promise<void> {
  const child = retiringChild;
  if (!child) return;
  const deadline = Date.now() + 3500;
  while (child.exitCode === null && child.signalCode === null) {
    assertBackendStartCurrent(generation);
    if (Date.now() >= deadline) throw new Error("The previous Forge backend is still shutting down.");
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (retiringChild === child) retiringChild = null;
}

class NativeDiffContentProvider implements vscode.TextDocumentContentProvider {
  private readonly documents = new Map<string, string>();

  create(label: string, content: string, language = "text"): vscode.Uri {
    const extension = ({ xml: "xml", lua: "lua", json: "json", markdown: "md" } as Record<string, string>)[language] || "txt";
    const safeLabel = label.replace(/[^a-z0-9._-]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "preview";
    const uri = vscode.Uri.parse(`x4forge-preview:/${crypto.randomBytes(12).toString("hex")}/${safeLabel}.${extension}`);
    this.documents.set(uri.toString(), content);
    while (this.documents.size > 24) this.documents.delete(this.documents.keys().next().value as string);
    return uri;
  }

  provideTextDocumentContent(uri: vscode.Uri): string | undefined {
    const finish = beginNativeOperation('native.provider.read');
    let outcome: ForgePerformanceOutcome = 'ok';
    try {
      return this.documents.get(uri.toString());
    } catch (error) {
      outcome = 'error';
      throw error;
    } finally {
      finish(outcome);
    }
  }
}

let nativeDiffProvider: NativeDiffContentProvider | null = null;

interface NativeNodeEntry {
  content: Uint8Array;
  token: string;
  nodeIds: string[];
  title: string;
  readOnly: boolean;
  ctime: number;
  mtime: number;
}

class NativeNodeFileSystemProvider implements vscode.FileSystemProvider {
  private readonly entries = new Map<string, NativeNodeEntry>();
  private readonly pending = new Map<string, { uri: vscode.Uri; resolve: (result: NativeNodeSelectionResult) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly changeEmitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changeEmitter.event;

  create(request: NativeNodeSelectionRequest): vscode.Uri {
    const key = crypto.createHash('sha1').update(request.nodeIds.join('\0')).digest('hex').slice(0, 12);
    const token = request.token.replace(/[^a-z0-9_-]/gi, '').slice(0, 32) || 'selection';
    const safeTitle = request.title.replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'selected-nodes.xml';
    const uri = vscode.Uri.parse(`x4forge-node:/${key}/${token}/${safeTitle.endsWith('.xml') ? safeTitle : `${safeTitle}.xml`}`);
    const now = Date.now();
    const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
    if (!open?.isDirty) {
      const existing = this.entries.get(uri.toString());
      this.entries.set(uri.toString(), {
        content: Buffer.from(request.content, 'utf8'), token: request.token, nodeIds: request.nodeIds.slice(), title: request.title,
        readOnly: request.readOnly, ctime: existing?.ctime || now, mtime: now,
      });
      if (existing) this.changeEmitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
    }
    while (this.entries.size > 40) {
      const first = this.entries.keys().next().value as string;
      if (vscode.workspace.textDocuments.some(document => document.uri.toString() === first && document.isDirty)) break;
      this.entries.delete(first);
    }
    return uri;
  }

  metadata(uri: vscode.Uri): NativeNodeEntry | undefined { return this.entries.get(uri.toString()); }
  watch(): vscode.Disposable { return new vscode.Disposable(() => undefined); }
  stat(uri: vscode.Uri): vscode.FileStat {
    const entry = this.entries.get(uri.toString());
    if (!entry) throw vscode.FileSystemError.FileNotFound(uri);
    return { type: vscode.FileType.File, ctime: entry.ctime, mtime: entry.mtime, size: entry.content.byteLength, permissions: entry.readOnly ? vscode.FilePermission.Readonly : undefined };
  }
  readDirectory(): [string, vscode.FileType][] { return []; }
  createDirectory(): void { throw vscode.FileSystemError.NoPermissions('Node documents are virtual.'); }
  readFile(uri: vscode.Uri): Uint8Array {
    const finish = beginNativeOperation('native.provider.read');
    let outcome: ForgePerformanceOutcome = 'ok';
    try {
      const entry = this.entries.get(uri.toString());
      if (!entry) throw vscode.FileSystemError.FileNotFound(uri);
      // VS Code/Antigravity's native Revert reloads provider bytes without reliably
      // emitting onDidChangeTextDocument for virtual file-system documents. Clear
      // diagnostics produced by the discarded dirty buffer, then validate the
      // restored provider content after the editor has consumed this read.
      const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
      if (open?.isDirty && (diagCollection?.get(uri)?.length || 0) > 0) {
        diagCollection?.delete(uri);
        setTimeout(() => {
          const restored = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
          if (restored) scheduleNodeDocumentValidation(restored, 80);
        }, 80);
      }
      return entry.content;
    } catch (error) {
      outcome = 'error';
      throw error;
    } finally {
      finish(outcome);
    }
  }
  async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const finish = beginNativeOperation('native.provider.write');
    let outcome: ForgePerformanceOutcome = 'ok';
    try {
      const entry = this.entries.get(uri.toString());
      if (!entry) throw vscode.FileSystemError.FileNotFound(uri);
      if (entry.readOnly) throw vscode.FileSystemError.NoPermissions('This selection contains opaque raw XML and is view-only.');
      const activePanel = panel;
      if (!activePanel) throw vscode.FileSystemError.Unavailable('The X4 Forge Studio panel is closed. Reopen it before saving node edits.');
      const requestId = crypto.randomUUID();
      const result = await new Promise<NativeNodeSelectionResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(requestId);
          reject(new Error('Forge did not answer the node-save request within 30 seconds. Nothing was applied.'));
        }, 30_000);
        this.pending.set(requestId, { uri, resolve, reject, timer });
        void activePanel.webview.postMessage({
          source: 'x4forge-native-host', type: 'apply-node-selection', requestId,
          content: Buffer.from(content).toString('utf8'), token: entry.token, nodeIds: entry.nodeIds,
        });
      });
      if (!result.ok) throw vscode.FileSystemError.Unavailable(result.message);
      entry.content = Buffer.from(result.content ?? Buffer.from(content).toString('utf8'), 'utf8');
      entry.token = result.token || entry.token;
      entry.mtime = Date.now();
      this.changeEmitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
      void vscode.window.setStatusBarMessage(`X4 Forge: ${result.message}`, 8000);
    } catch (error) {
      outcome = 'error';
      throw error;
    } finally {
      finish(outcome);
    }
  }
  delete(): void { throw vscode.FileSystemError.NoPermissions('Node documents are virtual.'); }
  rename(): void { throw vscode.FileSystemError.NoPermissions('Node documents are virtual.'); }

  accept(result: NativeNodeSelectionResult): boolean {
    const pending = this.pending.get(result.requestId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pending.delete(result.requestId);
    pending.resolve(result);
    return true;
  }
}

let nativeNodeProvider: NativeNodeFileSystemProvider | null = null;

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function log(line: string): void {
  output.appendLine(`[${new Date().toISOString()}] ${line}`);
}

function cfg() {
  const c = vscode.workspace.getConfiguration("x4forge");
  return {
    attachUrl: (c.get<string>("attachUrl") || "").trim().replace(/\/+$/, ""),
    forgeRoot: (c.get<string>("forgeRoot") || "").trim(),
    stateDir: (c.get<string>("stateDir") || "").trim(),
    nodePath: (c.get<string>("nodePath") || "").trim(),
    autoOpen: c.get<boolean>("autoOpen") === true,
    debug: ((c.get<string>("debug") || "off").trim() as "off" | "inspect" | "inspect-brk"),
    writeXmlAssociations: c.get<boolean>("writeXmlAssociations") === true,
  };
}

/**
 * Gold-standard debugging: attach the IDE's Node debugger to the sidecar's --inspect port.
 * Works identically in VS Code and Antigravity — both bundle ms-vscode.js-debug (verified),
 * which registers the `node` attach type this config uses. `continueOnAttach` is true for
 * plain --inspect (the process is already running) and false for --inspect-brk (stay paused
 * at the first line so the developer can step through startup).
 */
async function attachSidecarDebugger(debugPort: number, appRoot: string, brk: boolean): Promise<void> {
  try {
    const started = await vscode.debug.startDebugging(undefined, {
      type: "node",
      request: "attach",
      name: "X4 Forge Sidecar",
      address: "127.0.0.1",
      port: debugPort,
      continueOnAttach: !brk,
      sourceMaps: true,
      // When forgeRoot points at a real build, dist/server.cjs.map sits here → TS breakpoints.
      outFiles: [path.join(appRoot, "dist", "**", "*.cjs")],
      skipFiles: ["<node_internals>/**"],
      restart: false,
    });
    log(started
      ? `debugger attached to the sidecar on inspector port ${debugPort} (session "X4 Forge Sidecar")`
      : `debugger attach on port ${debugPort} was not started (is js-debug available in this host?)`);
  } catch (err) {
    log(`debugger attach failed on port ${debugPort}: ${err instanceof Error ? err.message : String(err)} — ` +
      `the inspector is still open; attach manually via chrome://inspect (127.0.0.1:${debugPort}).`);
  }
}

async function fetchWithTimeout(url: string, ms: number, init: RequestInit = {}): Promise<Response | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Positively identify a Forge backend (not just "some local HTTP server") via the
 * public self-documenting agent schema endpoint.
 */
async function probeForge(baseUrl: string, timeoutMs = 3000): Promise<boolean> {
  const res = await fetchWithTimeout(`${baseUrl}/api/agent/schema`, timeoutMs);
  if (!res || !res.ok) return false;
  try {
    return hasForgeSchemaIdentity(await res.json());
  } catch {
    return false;
  }
}

async function probeOwnedForge(handle: BackendHandle) {
  const isChildRunning = () => !!handle.child && handle.child.exitCode === null && handle.child.signalCode === null;
  return checkOwnedBackendLiveness({
    childRunning: isChildRunning(),
    isChildRunning,
    probe: async (timeoutMs) => {
      if (!handle.token) return false;
      const res = await fetchWithTimeout(`${handle.baseUrl}/api/ai/keys/status`, timeoutMs, {
        method: "HEAD",
        headers: backendApiHeaders(handle),
      });
      return !!res?.ok;
    },
  });
}

/** Ask the OS for a free loopback port. */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error("no port assigned"))));
    });
  });
}

/** Verify a node executable actually runs. Returns its version string or null. */
function checkNodeExecutable(nodeExe: string): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const child = spawn(nodeExe, ["--version"], { windowsHide: true });
      let out = "";
      child.stdout?.on("data", (d) => (out += String(d)));
      child.on("error", () => resolve(null));
      child.on("exit", (code) => resolve(code === 0 ? out.trim() : null));
    } catch {
      resolve(null);
    }
  });
}

function showBackendError(message: string): void {
  log(`ERROR: ${message}`);
  void vscode.window.showErrorMessage(`X4 Forge: ${message}`, "Show Logs").then((pick) => {
    if (pick === "Show Logs") output.show(true);
  });
}

function currentIdeCapabilities() {
  const mcpStatus = mcpRegistration?.getStatus();
  return detectIdeCapabilities({
    installedExtensionIds: vscode.extensions.all.map(extension => extension.id),
    xmlAssociationsEnabled: cfg().writeXmlAssociations,
    backendState: backend ? (backend.owned ? 'managed' : 'attached') : 'stopped',
    mcpRegistration: mcpStatus
      ? {
          hostSupported: mcpStatus.hostSupported,
          state: mcpStatus.state,
          scope: mcpStatus.scope,
          boundWorkspaceId: mcpStatus.boundWorkspaceId,
          keyId: mcpStatus.keyId,
          lastErrorCode: mcpStatus.lastErrorCode,
        }
      : { hostSupported: detectHostMcpProviderApi(vscode).supported, state: 'disabled' },
  });
}

function showIdeCapabilities(): void {
  const finish = beginNativeOperation('native.command');
  let outcome: ForgePerformanceOutcome = 'ok';
  try {
    const lines = formatIdeCapabilityReport(currentIdeCapabilities());
    log('IDE capabilities:');
    for (const line of lines) log(`  ${line}`);
    output.show(true);
    void vscode.window.showInformationMessage('X4 Forge capability report written to the X4 Forge output channel.');
  } catch (error) {
    outcome = 'error';
    throw error;
  } finally {
    finish(outcome);
  }
}

// ---------------------------------------------------------------------------
// Backend acquisition: attach-first, then spawn
// ---------------------------------------------------------------------------

/** Resolve the directory containing dist/server.cjs (+ node_modules). */
function resolveAppRoot(context: vscode.ExtensionContext): { root: string; source: string } | null {
  const { forgeRoot } = cfg();
  const candidates: Array<{ root: string; source: string }> = [];
  if (forgeRoot) candidates.push({ root: forgeRoot, source: "x4forge.forgeRoot setting" });
  candidates.push({
    root: vscode.Uri.joinPath(context.extensionUri, "app").fsPath,
    source: "bundled app inside the extension",
  });
  for (const c of candidates) {
    if (fs.existsSync(path.join(c.root, "dist", "server.cjs"))) return c;
    log(`app root candidate rejected (no dist/server.cjs): ${c.root} (${c.source})`);
  }
  return null;
}

function resolveStateDir(context: vscode.ExtensionContext): string {
  const { stateDir } = cfg();
  if (stateDir) return stateDir;
  return path.join(context.globalStorageUri.fsPath, "state");
}

async function spawnSidecar(
  context: vscode.ExtensionContext, generation: number, exactWorkspaceId?: string,
): Promise<BackendHandle> {
  const finish = beginNativeOperation('native.backend.spawn');
  let outcome: ForgePerformanceOutcome = 'ok';
  try {
    const appRoot = resolveAppRoot(context);
    if (!appRoot) {
      throw new Error(
        "No Forge backend found: the extension has no bundled app and x4forge.forgeRoot is not set " +
          "to a built checkout (needs dist/server.cjs). Run the extension's stage-app build or set the setting.",
      );
    }

    const nodeExe = cfg().nodePath || "node";
    const nodeVersion = await checkNodeExecutable(nodeExe);
    if (!nodeVersion) {
      throw new Error(
        `Node.js executable not usable: "${nodeExe}". The Forge sidecar needs a real Node install ` +
          `(its native modules are built for it). Install Node.js or set x4forge.nodePath.`,
      );
    }

    const port = await findFreePort();
    assertBackendStartCurrent(generation);
    const token = crypto.randomBytes(32).toString("hex");
    const parentNonce = crypto.randomBytes(32).toString('hex');
    const nativeEpoch = crypto.randomBytes(16).toString('hex');
    const stateDir = resolveStateDir(context);
    fs.mkdirSync(stateDir, { recursive: true });
    // B51: persist the user's Directory Settings (config.json) in global storage, NOT the
    // extension's install dir — the latter is replaced on every extension update, which was
    // wiping the configured game/schema/workspace paths each time the user updated.
    const configDir = path.join(context.globalStorageUri.fsPath, "config");
    fs.mkdirSync(configDir, { recursive: true });
    // B53: the server's runtime-data root (AI keys, agent keys, spend meter, harvested schemas)
    // also persists in global storage — not the install dir the next update wipes.
    const dataDir = path.join(context.globalStorageUri.fsPath, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    // B43: gold-standard debugging — spawn under --inspect and auto-attach the IDE debugger.
    const debugMode = cfg().debug;
    const nodeArgs: string[] = [];
    let debugPort = 0;
    if (debugMode !== "off") {
      debugPort = await findFreePort();
      nodeArgs.push(`--${debugMode}=127.0.0.1:${debugPort}`);
    }

    const supervisorPath = path.join(__dirname, 'sidecar-supervisor.js');
    if (!fs.existsSync(supervisorPath)) {
      throw new Error(`Managed sidecar supervisor is missing: ${supervisorPath}. Rebuild the extension package.`);
    }
    const serverPath = path.join(appRoot.root, 'dist', 'server.cjs');
    assertBackendStartCurrent(generation);
    log(`spawning supervised sidecar: ${nodeExe} (${nodeVersion}) ${supervisorPath} ${serverPath} ${nodeArgs.join(" ")}`.replace(/\s+/g, " "));
    log(`  app root: ${appRoot.root} (${appRoot.source})`);
    log(`  port: ${port} (dynamically selected)  state dir: ${stateDir}`);
    if (debugPort) log(`  DEBUG: node inspector on 127.0.0.1:${debugPort} (${debugMode})`);

    const extensionVersion = context.extension?.packageJSON?.version;
    const child = spawn(nodeExe, [supervisorPath, serverPath, ...nodeArgs], {
      cwd: appRoot.root,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      env: {
        ...process.env,
        NODE_ENV: "production",
        PORT: String(port),
        STUDIO_API_TOKEN: token,
        X4_STATE_DIR: stateDir,
        X4_CONFIG_DIR: configDir, // B51: config.json persists across extension updates
        X4_DATA_DIR: dataDir,     // B53: AI/agent keys, spend meter, harvested schemas persist too
        X4_FORGE_EXTENSION_VERSION: typeof extensionVersion === "string" ? extensionVersion : "",
        X4_FORGE_PARENT_MODE: 'pipe-v1',
        X4_FORGE_PARENT_PID: String(process.pid),
        X4_FORGE_PARENT_NONCE: parentNonce,
        X4_FORGE_NATIVE_MODE: nativePerformanceHost ? 'ipc-v1' : '',
        X4_FORGE_NATIVE_EPOCH: nativePerformanceHost ? nativeEpoch : '',
        // Defense-in-depth: never allow the dev-only shell route in this shell.
        FORGE_ALLOW_RUN_COMMAND: "",
      },
    });
    startingChild = child;
    child.stdout?.on("data", (d) => output.append(String(d)));
    child.stderr?.on("data", (d) => output.append(String(d)));

    const handle: BackendHandle = { baseUrl: `http://127.0.0.1:${port}`, owned: true, child, port, token, debugPort };

    try {
      const binding = { nonce: parentNonce, epoch: nativeEpoch };
      const bridge = nativePerformanceHost?.attach({
        binding,
        channel: nativeChildEndpoint(child, binding),
        isCurrent: () => generation === backendStopGeneration && !stoppingChildren.has(child)
          && child.exitCode === null && child.signalCode === null
          && (startingChild === child || backend === handle),
      });
      if (bridge) {
        handle.nativeBridge = bridge;
        nativeBridges.set(child, bridge);
      }
    } catch {
      log("native performance channel unavailable; ordinary backend startup continues");
    }

    // Attach the debugger right after spawn (the inspector is up at process start). For
    // --inspect-brk the process is paused at entry until this attach + a manual continue.
    if (debugPort) {
      void attachSidecarDebugger(debugPort, appRoot.root, debugMode === "inspect-brk");
    }

    child.on("exit", (code, signal) => {
      retireNativeChild(child, "backend-exit");
      if (retiringChild === child) retiringChild = null;
      log(`sidecar exited (code=${code}, signal=${signal ?? "none"})`);
      const wasCurrent = backend === handle;
      if (wasCurrent) {
        backend = null;
        markStudioBackendOffline(handle.owned);
      }
      updateStatus();
      if (wasCurrent && !stoppingDeliberately) {
        // Watchdog (2026-07-16): anything can kill a long-lived local process (OOM killer, a
        // stray taskkill, AV software — lived: a broad Stop-Process sweep took out a healthy
        // sidecar mid-session). A ready-then-died backend is restartable by definition, so
        // restart it instead of dead-ending the studio on a manual command.
        void autoRestartSidecar(context, code);
      }
    });
    child.on("error", (err) => {
      retireNativeChild(child, "backend-error");
      log(`sidecar spawn error: ${err.message}`);
    });

    // Readiness: the server must answer its own public schema endpoint.
    try {
      const deadline = Date.now() + (debugMode === "off" ? 30_000 : 120_000);
      while (Date.now() < deadline) {
        assertBackendStartCurrent(generation, child);
        if (await probeForge(handle.baseUrl, 1500)) {
          assertBackendStartCurrent(generation, child);
          await bindBackendWorkspace(context, handle, generation, exactWorkspaceId);
          assertBackendStartCurrent(generation, child);
          log(`sidecar ready at ${handle.baseUrl}`);
          return handle;
        }
        await new Promise((r) => setTimeout(r, 400));
      }
      assertBackendStartCurrent(generation, child);
      // A debugger may deliberately hold the backend before its first instruction.
      if (debugMode === "inspect-brk") {
        log(`sidecar is paused at startup (--inspect-brk) — continue execution in the debugger to start the server.`);
        return handle;
      }
      throw new Error("Forge backend did not become ready within 30s. See \"X4 Forge\" output for its logs.");
    } catch (error) {
      requestManagedSidecarStop(child);
      throw error;
    } finally {
      if (startingChild === child) startingChild = null;
    }
  } catch (error) {
    outcome = generation !== backendStopGeneration ? 'superseded' : 'error';
    throw error;
  } finally {
    finish(outcome);
  }
}

// Sidecar watchdog: auto-restart after an UNEXPECTED exit (deliberate stops set
// stoppingDeliberately and never come here). Capped to RESTART_MAX unexpected exits per
// RESTART_WINDOW_MS so a genuinely-broken backend (boot crash-loop) degrades to the old
// run-Open-Studio-again error instead of spinning forever.
const RESTART_WINDOW_MS = 5 * 60_000;
const RESTART_MAX = 3;
let restartTimestamps: number[] = [];

async function autoRestartSidecar(context: vscode.ExtensionContext, exitCode: number | null): Promise<void> {
  const generation = backendStopGeneration;
  const finish = beginNativeOperation('native.backend.restart');
  let outcome: ForgePerformanceOutcome = 'ok';
  try {
    const now = Date.now();
    restartTimestamps = restartTimestamps.filter((t) => now - t < RESTART_WINDOW_MS);
    if (restartTimestamps.length >= RESTART_MAX) {
      outcome = 'error';
      showBackendError(
        `The Forge backend exited unexpectedly (code ${exitCode ?? "?"}) and auto-restart gave up ` +
          `after ${RESTART_MAX} attempts in 5 minutes. See "X4 Forge" output for its logs, then run ` +
          `"X4 Forge: Open Studio" again.`,
      );
      return;
    }
    restartTimestamps.push(now);
    const attempt = restartTimestamps.length;
    log(`sidecar exited unexpectedly (code ${exitCode ?? "?"}) — auto-restarting (attempt ${attempt}/${RESTART_MAX})`);
    await new Promise((r) => setTimeout(r, 1000 * attempt)); // linear backoff: 1s, 2s, 3s
    if (backend || generation !== backendStopGeneration) { outcome = 'superseded'; return; }
    try {
      const saved = context.globalState.get<string>('x4forge.workspaceId') ?? '';
      const handle = await ensureBackend(context, saved);
      assertBackendStartCurrent(generation, handle.child);
      log(`sidecar auto-restarted at ${handle.baseUrl}`);
      void vscode.window.showInformationMessage(
        "X4 Forge: the backend stopped unexpectedly and was restarted automatically.",
      );
    } catch (err) {
      if (generation !== backendStopGeneration) { outcome = 'superseded'; return; }
      outcome = 'error';
      showBackendError(
        `The Forge backend exited unexpectedly and auto-restart failed: ` +
          `${err instanceof Error ? err.message : String(err)} — run "X4 Forge: Open Studio" again.`,
      );
    }
  } catch (error) {
    outcome = generation !== backendStopGeneration ? 'superseded' : 'error';
    throw error;
  } finally {
    finish(outcome);
  }
}

async function ensureBackend(context: vscode.ExtensionContext, exactWorkspaceId?: string): Promise<BackendHandle> {
  const generation = backendStopGeneration;
  return backendEnsurer.run(
    () => ensureBackendOnce(context, exactWorkspaceId),
    (handle) => {
      assertBackendStartCurrent(generation, handle.child);
      if (exactWorkspaceId !== undefined) {
        if (!handle.owned) throw new Error("The configured backend is externally managed.");
        if ((!handle.debugPort || handle.workspaceId) && (!handle.workspaceId
          || (exactWorkspaceId && handle.workspaceId !== exactWorkspaceId))) {
          throw new Error("The saved Forge workspace could not be confirmed. Open Studio to select a workspace.");
        }
      }
      bindStudioPanels(handle);
    },
    exactWorkspaceId,
  );
}

async function ensureBackendOnce(context: vscode.ExtensionContext, exactWorkspaceId?: string): Promise<BackendHandle> {
  const generation = backendStopGeneration;
  const finish = beginNativeOperation('native.backend.ensure');
  let outcome: ForgePerformanceOutcome = 'ok';
  try {
    // Reuse a live handle.
    const existing = backend;
    if (existing) {
      const ownedLiveness = existing.owned ? await probeOwnedForge(existing) : null;
      const live = ownedLiveness?.live ?? await probeForge(existing.baseUrl, 2000);
      assertBackendStartCurrent(generation);
      if (live && backend === existing) {
        if (ownedLiveness?.reason === "responsive" && ownedLiveness.recoveredAfterRetry) {
          log(`owned backend at ${existing.baseUrl} responsive after lightweight liveness retry ${ownedLiveness.attempts}; retaining handle`);
        } else if (ownedLiveness?.reason === "running-but-busy") {
          log(`owned backend at ${existing.baseUrl} remains running but busy after ${ownedLiveness.attempts} bounded lightweight probes; retaining handle`);
        }
        return existing;
      }
      if (backend && backend !== existing) { outcome = 'superseded'; return backend; }
      if (backend === existing) {
        const detail = ownedLiveness
          ? ` after ${ownedLiveness.attempts} lightweight check${ownedLiveness.attempts === 1 ? "" : "s"}`
          : "";
        log(`existing backend at ${existing.baseUrl} no longer answers${detail}; discarding handle`);
      }
      if (existing.owned && existing.child && existing.child.exitCode === null && existing.child.signalCode === null) {
        stoppingDeliberately = true;
        try {
          requestManagedSidecarStop(existing.child);
        } finally {
          stoppingDeliberately = false;
        }
      }
      if (backend === existing) {
        backend = null;
        markStudioBackendOffline(existing.owned);
      }
    }

    // Scratch launch roles are checked by the managed server. An attached server
    // would bypass that check, including when the scratch opt-in is malformed.
    const { attachUrl } = cfg();
    if (attachUrl && process.env.X4_FORGE_DEV_SCRATCH_SETTINGS === undefined) {
      const available = await probeForge(attachUrl);
      assertBackendStartCurrent(generation);
      if (available) {
        if (exactWorkspaceId !== undefined) throw new Error("A Forge backend already answers at the configured external address.");
        log(`attached to already-running Forge at ${attachUrl} (externally owned — will not be stopped by the extension)`);
        backend = { baseUrl: attachUrl, owned: false };
        updateStatus();
        return backend;
      }
      log(`no Forge answering at ${attachUrl}; starting a managed sidecar`);
    }

    await awaitManagedSidecarRetirement(generation);
    assertBackendStartCurrent(generation);
    backend = await spawnSidecar(context, generation, exactWorkspaceId);
    const handle = backend;
    try {
      assertBackendStartCurrent(generation, handle.child);
    } catch (error) {
      backend = null;
      if (handle.child) requestManagedSidecarStop(handle.child);
      throw error;
    }
    updateStatus();
    return handle;
  } catch (error) {
    outcome = generation !== backendStopGeneration ? 'superseded' : 'error';
    throw error;
  } finally {
    finish(outcome);
  }
}

function stopOwnedSidecar(reason: string): boolean {
  const finish = beginNativeOperation('native.backend.stop');
  let outcome: ForgePerformanceOutcome = 'ok';
  try {
    backendStopGeneration++;
    const pending = startingChild;
    startingChild = null;
    if (pending) requestManagedSidecarStop(pending);
    if (!backend?.owned || !backend.child) return !!pending;
    log(`stopping owned sidecar (${reason})`);
    const owned = backend;
    backend = null;
    markStudioBackendOffline(owned.owned);
    stoppingDeliberately = true;
    try {
      requestManagedSidecarStop(owned.child!);
    } finally {
      stoppingDeliberately = false;
    }
    updateStatus();
    return true;
  } catch (error) {
    outcome = 'error';
    throw error;
  } finally {
    finish(outcome);
  }
}

// ---------------------------------------------------------------------------
// Webview
// ---------------------------------------------------------------------------

function webviewHtml(webview: vscode.Webview, forgeUrl: string, mode: string, frameId: string): string {
  // The Forge page is served BY ITS OWN BACKEND (token pre-injected, all API calls
  // same-origin inside the frame) — the webview shell only needs to host the iframe.
  // Loopback http is a "potentially trustworthy" origin, so framing it is allowed.
  const nonce = crypto.randomBytes(18).toString("base64");
  const forgeOrigin = new URL(forgeUrl).origin;
  const csp = [
    "default-src 'none'",
    "frame-src http://127.0.0.1:* http://localhost:*",
    "style-src 'unsafe-inline'",
    `script-src 'nonce-${nonce}'`,
  ].join("; ");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #0c0e12; }
    iframe { border: 0; width: 100%; height: 100%; display: block; }
    .badge { position: fixed; right: 10px; top: 38px; z-index: 2; padding: 3px 8px; border-radius: 5px; background: rgba(17, 20, 26, 0.92); border: 1px solid rgba(255, 255, 255, 0.12); font: 11px system-ui, sans-serif; color: #cbd5e1; pointer-events: none; }
    #backend-notice { position: fixed; top: 0; left: 0; right: 0; z-index: 1; padding: 8px; color: #fff; background: #452912; font: 13px sans-serif; }
  </style>
</head>
<body>
  <iframe id="forge-frame" src="${forgeUrl}/" allow="clipboard-read; clipboard-write"></iframe>
  <div class="badge" id="forge-badge" hidden>X4 Forge Studio — ${mode}</div>
  <div id="backend-notice" role="status" hidden></div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const frame = document.getElementById('forge-frame');
    const badge = document.getElementById('forge-badge');
    const notice = document.getElementById('backend-notice');
    const frameId = ${JSON.stringify(frameId)};
    const forgeOrigin = ${JSON.stringify(forgeOrigin)};
    window.addEventListener('message', (event) => {
      if (!notice.hidden || event.source !== frame.contentWindow || event.origin !== forgeOrigin) return;
      const data = event.data;
      if (!data || data.source !== 'x4forge-studio' || !['open-workspace-file', 'open-validated-source', 'open-bound-workspace-file', 'open-text-diff', 'open-node-selection', 'node-selection-result', 'open-external-url', 'release-native-action', 'workspace-authority-changed'].includes(data.type)) return;
      vscode.postMessage({ ...data, frameId });
    });
    window.addEventListener('message', (event) => {
      const data = event.data;
      if (data?.source === 'x4forge-native-host' && data.type === 'backend-offline') {
        if (event.source === frame.contentWindow || data.frameId !== frameId) return;
        if (badge) {
          badge.textContent = 'X4 Forge Studio — backend stopped';
          badge.hidden = false;
        }
        notice.textContent = data.message;
        notice.hidden = false;
        return;
      }
      if (!data || data.source !== 'x4forge-native-host' || !['apply-node-selection', 'release-native-result'].includes(data.type)) return;
      frame.contentWindow.postMessage(data, forgeOrigin);
    });
  </script>
</body>
</html>`;
}

function updateStatus(): void {
  if (!backend) {
    statusItem.hide();
    return;
  }
  statusItem.text = backend.owned
    ? `$(rocket) X4 Forge: sidecar :${backend.port}`
    : `$(plug) X4 Forge: attached ${backend.baseUrl.replace(/^https?:\/\//, "")}`;
  statusItem.tooltip = backend.owned
    ? `Managed Forge backend on ${backend.baseUrl} (started by this extension; stopped on deactivate)`
    : `Attached to an externally-run Forge at ${backend.baseUrl} (the extension will never stop it)`;
  statusItem.command = "x4forge.showLogs";
  statusItem.show();
}

function trackStudioPanel(context: vscode.ExtensionContext, nextPanel: vscode.WebviewPanel): string {
  const panelKey = `studio-${nextStudioPanelKey++}`;
  studioPanels.set(panelKey, nextPanel);
  panelBinding.track(panelKey, (current) => {
    if (!backend) return;
    const frame = { id: crypto.randomBytes(18).toString('hex'), handle: backend };
    studioFrames.set(panelKey, frame);
    nextPanel.webview.html = webviewHtml(
      nextPanel.webview,
      current.baseUrl,
      current.owned ? `managed sidecar on port ${current.port}` : `attached to ${current.baseUrl}`,
      frame.id,
    );
    log(`studio panel bound to ${current.baseUrl}`);
  });
  if (nextPanel.active) panelBinding.setActive(panelKey);
  syncCanonicalStudioPanel();
  context.subscriptions.push(nextPanel.webview.onDidReceiveMessage((message) => {
    const frame = studioFrames.get(panelKey);
    if (frame && backend === frame.handle && message?.frameId === frame.id) {
      void handleStudioMessage(context, message, frame.handle);
    }
  }));
  nextPanel.onDidChangeViewState(() => {
    if (nextPanel.active) {
      panelBinding.setActive(panelKey);
    } else if (panelBinding.getActiveKey() === panelKey) {
      for (const [candidateKey, candidate] of studioPanels) {
        if (candidate.active) {
          panelBinding.setActive(candidateKey);
          break;
        }
      }
    }
    syncCanonicalStudioPanel();
  });
  nextPanel.onDidDispose(() => {
    studioFrames.delete(panelKey);
    studioPanels.delete(panelKey);
    panelBinding.untrack(panelKey);
    for (const [candidateKey, candidate] of studioPanels) {
      if (candidate.active) {
        panelBinding.setActive(candidateKey);
        break;
      }
    }
    syncCanonicalStudioPanel();
  });
  return panelKey;
}

function syncCanonicalStudioPanel(): void {
  const activeKey = panelBinding.getActiveKey();
  panel = activeKey ? studioPanels.get(activeKey) ?? null : null;
}

async function handleStudioMessage(context: vscode.ExtensionContext, value: unknown, handle: BackendHandle): Promise<void> {
  const authority = value as { source?: unknown; type?: unknown; workspaceId?: unknown } | null;
  if (authority?.source === 'x4forge-studio' && authority.type === 'workspace-authority-changed') {
    const workspaceId = String(authority.workspaceId || '');
    if (!/^ws_[a-f0-9]{24}$/i.test(workspaceId)) {
      log('workspace authority change refused: malformed workspace id');
      return;
    }
    try {
      if (!handle.owned || !handle.token || !handle.clientId) return;
      const response = await fetch(`${handle.baseUrl}/api/agent/workspaces/bootstrap`, {
        method: 'POST',
        headers: workspaceAuthorityHeaders(
          freshActionOperationHeaders(backendApiHeaders(handle, true)),
          workspaceId,
        ),
        body: JSON.stringify({ clientId: handle.clientId, workspaceId }),
      });
      const body = await response.json() as { workspaceId?: string; error?: string };
      if (backend !== handle) return;
      if (!response.ok || body.workspaceId !== workspaceId) throw new Error(body.error || `HTTP ${response.status}`);
      if (handle.workspaceId !== workspaceId) handle.workspaceSelection = (handle.workspaceSelection ?? 0) + 1;
      handle.workspaceId = workspaceId;
      await context.globalState.update('x4forge.workspaceId', workspaceId);
      log(`workspace authority selected by Studio tab: ${workspaceId}`);
      void mcpRegistration?.handleWorkspaceAuthorityChange(workspaceId);
    } catch (error) {
      log(`workspace authority change failed closed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return;
  }
  const request = parseNativeEditorRequest(value);
  if (!request) return;
  const panelHandle = handle;
  try {
    if (request.type === "release-native-action") {
      await handleNativeReleaseAction(context, request);
      return;
    }
    if (request.type === "open-external-url") {
      const launch = resolveExternalUrlLaunch(request.url);
      if (!launch) throw new Error("The external page is not on Forge's allowlist.");
      await new Promise<void>((resolve, reject) => {
        const child = spawn(launch.executable, launch.args, { detached: true, stdio: "ignore", windowsHide: true });
        child.once("error", reject);
        child.once("spawn", () => {
          child.unref();
          resolve();
        });
      });
      log(`external page opened: ${request.url}`);
      return;
    }
    if (request.type === "node-selection-result") {
      nativeNodeProvider?.accept(request);
      return;
    }
    if (request.type === "open-node-selection") {
      if (!nativeNodeProvider) throw new Error("The native node editor provider is not ready.");
      const uri = nativeNodeProvider.create(request);
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.languages.setTextDocumentLanguage(document, 'xml');
      await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: true, preserveFocus: true });
      if (request.warnings.length) void vscode.window.showWarningMessage(`X4 Forge node view: ${request.warnings.join(' ')}`);
      log(`native node selection opened: ${request.nodeIds.length} node(s) · ${request.title}${request.readOnly ? ' · read-only' : ''}`);
      return;
    }
    if (request.type === "open-text-diff") {
      if (!nativeDiffProvider) throw new Error("The native diff provider is not ready.");
      const left = nativeDiffProvider.create(request.leftLabel, request.leftContent, request.language);
      const right = nativeDiffProvider.create(request.rightLabel, request.rightContent, request.language);
      await vscode.commands.executeCommand("vscode.diff", left, right, request.title, { preview: false });
      log(`native diff opened: ${request.title}`);
      return;
    }
    const boundWorkspaceId = panelHandle.workspaceId;
    const handle = await ensureBackend(context);
    if (!handle.owned || !handle.token) throw new Error("Native file opening requires the extension-managed Forge sidecar.");
    const headers = backendApiHeaders(handle);
    const [workspaceResponse, configResponse] = await Promise.all([
      fetch(`${handle.baseUrl}/api/agent/workspace`, { headers }),
      fetch(`${handle.baseUrl}/api/schema/config`, { headers }),
    ]);
    const workspaceData = (await workspaceResponse.json()) as { workspace?: { sourceFolder?: string; sourceStamp?: { dir?: string } } };
    const configData = (await configResponse.json()) as {
      resolved?: { modWorkspacePath?: string };
      config?: { modWorkspacePath?: string };
      workspaceRoot?: { id: string; path: string };
    };
    if (!workspaceResponse.ok || !configResponse.ok) throw new Error("Forge could not resolve the active workspace and directory settings.");
    const boundRoot = request.type === "open-bound-workspace-file" ? configData.workspaceRoot : undefined;
    if (request.type === "open-bound-workspace-file" && (!boundRoot
      || boundRoot.id !== request.expectedWorkspaceRootId
      || typeof boundRoot.path !== "string" || !path.isAbsolute(boundRoot.path))) {
      throw new Error("The configured Mod Workspace folder changed or is unavailable. Refresh Project Files.");
    }
    const workspaceRoot = (boundRoot?.path || configData.resolved?.modWorkspacePath || configData.config?.modWorkspacePath || "").trim();
    if (!workspaceRoot) throw new Error("No Mod Workspace folder is configured.");
    const sourceFolder = request.sourceFolder
      ? path.resolve(workspaceRoot, request.sourceFolder)
      : String(workspaceData.workspace?.sourceFolder || "").trim();
    if (!sourceFolder) throw new Error("This canvas has no source folder yet. Import or materialize it in the Mod Workspace first.");
    const resolution = resolveNativeEditorFile(workspaceRoot, sourceFolder, request.path);
    if ("code" in resolution) {
      if (resolution.code === "binary_file") void vscode.window.showInformationMessage(`X4 Forge: ${resolution.message}`);
      else throw new Error(resolution.message);
      return;
    }
    const sourceRoot = fs.realpathSync(sourceFolder);
    const locked = request.type === "open-validated-source";
    const bindingCurrent = () => backend === handle && panelHandle === handle
      && !!boundWorkspaceId && handle.workspaceId === boundWorkspaceId;
    if (locked) {
      const original = workspaceData.workspace?.sourceStamp?.dir;
      if (!bindingCurrent() || !original || path.relative(sourceRoot, fs.realpathSync(original)) !== "") {
        throw new Error("The active project changed. Revalidate before jumping to this diagnostic.");
      }
    }
    const alreadyMounted = (vscode.workspace.workspaceFolders || []).some((folder) => {
      try { return fs.realpathSync(folder.uri.fsPath).toLowerCase() === sourceRoot.toLowerCase(); }
      catch { return path.resolve(folder.uri.fsPath).toLowerCase() === sourceRoot.toLowerCase(); }
    });
    if (!locked && !alreadyMounted) {
      const mounted = vscode.workspace.updateWorkspaceFolders(
        vscode.workspace.workspaceFolders?.length || 0,
        0,
        { uri: vscode.Uri.file(sourceRoot), name: `X4 Mod: ${path.basename(sourceRoot)}` },
      );
      if (!mounted) throw new Error(`Antigravity refused to mount ${path.basename(sourceRoot)} as an IDE workspace folder.`);
      log(`native project mounted: ${sourceRoot}`);
    }
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(resolution.filePath));
    const version = document.version;
    const verifyLockedDocument = () => {
      const current = resolveNativeEditorFile(workspaceRoot, sourceRoot, request.path);
      if (!bindingCurrent() || !current.ok || path.relative(resolution.filePath, current.filePath) !== ""
          || path.relative(current.filePath, document.uri.fsPath) !== "") {
        throw new Error("The active project or source path changed. Revalidate before jumping to this diagnostic.");
      }
      const error = checkNativeDiagnosticSource(current.filePath, request, document.getText(), document.isDirty);
      if (error) throw new Error(error);
    };
    if (locked) verifyLockedDocument();
    const editor = await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: false, preserveFocus: false });
    if (locked && (!bindingCurrent() || editor.document !== document || document.isDirty || document.version !== version)) {
      throw new Error("The active source changed. Revalidate before jumping to this diagnostic.");
    }
    if (locked) verifyLockedDocument();
    if (request.line !== undefined) {
      const line = locked ? request.line : Math.min(request.line, Math.max(0, document.lineCount - 1));
      const column = locked ? request.column ?? 0 : Math.min(request.column || 0, document.lineAt(line).text.length);
      const position = new vscode.Position(line, column);
      editor.selection = new vscode.Selection(position, position);
      editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
    log(`native editor opened: ${resolution.relativePath}`);
  } catch (error) {
    if (request.type === "release-native-action") {
      postNativeReleaseResult({ requestId: request.requestId, ok: false, code: "NATIVE_RELEASE_FAILED", message: error instanceof Error ? error.message : String(error) });
      return;
    }
    showBackendError(`Studio request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function postNativeReleaseResult(result: Omit<NativeReleaseResult, "source" | "type">): void {
  void panel?.webview.postMessage({ source: "x4forge-native-host", type: "release-native-result", ...result } satisfies NativeReleaseResult);
}

async function configuredModWorkspaceRoot(context: vscode.ExtensionContext): Promise<string> {
  const handle = await ensureBackend(context);
  const headers = handle.token ? { Authorization: `Bearer ${handle.token}` } : undefined;
  const response = await fetch(`${handle.baseUrl}/api/schema/config`, { headers });
  const body = await response.json() as { resolved?: { modWorkspacePath?: string }; config?: { modWorkspacePath?: string }; error?: string };
  if (!response.ok) throw new Error(body.error || "Forge could not resolve the Mod Workspace folder.");
  const root = String(body.resolved?.modWorkspacePath || body.config?.modWorkspacePath || "").trim();
  if (!root) throw new Error("Configure a Mod Workspace Folder before exporting a release.");
  return root;
}

async function handleNativeReleaseAction(context: vscode.ExtensionContext, envelope: NativeReleaseRequest): Promise<void> {
  const request = envelope.request;
  if (request.action === "select-preview") {
    const selected = await vscode.window.showOpenDialog({ canSelectMany: false, canSelectFiles: true, canSelectFolders: false, title: "Select Steam Workshop preview", filters: { "PNG or JPEG image": ["png", "jpg", "jpeg"] } });
    if (!selected?.[0]) return postNativeReleaseResult({ requestId: envelope.requestId, ok: false, cancelled: true, code: "SELECTION_CANCELLED", message: "Preview selection cancelled." });
    const stat = fs.lstatSync(selected[0].fsPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error("Select a regular PNG/JPG preview no larger than 1 MB.");
    return postNativeReleaseResult({ requestId: envelope.requestId, ok: true, code: "PREVIEW_SELECTED", message: "Preview selected; Forge will validate its image structure and dimensions during preparation.", path: selected[0].fsPath, sizeBytes: stat.size });
  }
  if (request.action === "select-workshop-tool") {
    const selected = await vscode.window.showOpenDialog({ canSelectMany: false, canSelectFiles: true, canSelectFolders: false, title: "Select Egosoft WorkshopTool.exe", filters: { "Egosoft Workshop Tool": ["exe"] } });
    if (!selected?.[0]) return postNativeReleaseResult({ requestId: envelope.requestId, ok: false, cancelled: true, code: "SELECTION_CANCELLED", message: "WorkshopTool selection cancelled." });
    const inspected = inspectNativeWorkshopTool(selected[0].fsPath);
    if (!inspected.ok || !inspected.path) throw new Error(inspected.message);
    return postNativeReleaseResult({ requestId: envelope.requestId, ok: true, code: "WORKSHOP_TOOL_SELECTED", message: inspected.message, path: inspected.path });
  }

  const workspaceRoot = await configuredModWorkspaceRoot(context);
  if (request.action === "export-artifact") {
    const source = resolveVerifiedReleaseArtifact(workspaceRoot, request.platform, request.sourcePath, request.sha256, request.sizeBytes);
    if (source.ok === false) throw new Error(source.message);
    const destination = await vscode.window.showSaveDialog({ title: `Save verified ${request.platform === "nexus" ? "Nexus" : "Steam rollback"} ZIP`, defaultUri: vscode.Uri.file(path.join(workspaceRoot, request.suggestedName)), filters: { "ZIP archive": ["zip"] }, saveLabel: "Save verified ZIP" });
    if (!destination) return postNativeReleaseResult({ requestId: envelope.requestId, ok: false, cancelled: true, code: "EXPORT_CANCELLED", message: "Save cancelled; the verified internal artifact was not changed." });
    const copied = copyVerifiedReleaseArtifact(source.sourcePath, destination.fsPath, source.sha256, source.sizeBytes);
    if (copied.ok === false) throw new Error(copied.message);
    return postNativeReleaseResult({ requestId: envelope.requestId, ok: true, code: "ARTIFACT_EXPORTED", message: `Saved ${path.basename(destination.fsPath)}; ${copied.sizeBytes} bytes and SHA-256 verified after the write.`, path: destination.fsPath, sha256: copied.sha256, sizeBytes: copied.sizeBytes });
  }
  const tool = inspectNativeWorkshopTool(request.toolPath);
  if (!tool.ok) throw new Error(`Workshop command refused: ${tool.message}`);
  const terminalRoot = resolveSteamTerminalRoot(workspaceRoot, request.stagedModPath);
  if (terminalRoot.ok === false) throw new Error(terminalRoot.message);
  const terminal = vscode.window.createTerminal({ name: "X4 Forge Steam Workshop", cwd: terminalRoot.cwd });
  terminal.show(false);
  terminal.sendText(request.command, false);
  return postNativeReleaseResult({ requestId: envelope.requestId, ok: true, code: "STEAM_COMMAND_INSERTED", message: "The official WorkshopTool command is visible in a terminal but has not run. Review it, then press Enter yourself to authenticate/upload." });
}

function bindStudioPanels(handle: BackendHandle): boolean {
  return backend === handle && panelBinding.bind(handle);
}

function offlineStudioHtml(): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'">
<title>X4 Forge Studio</title></head><body><h1>Forge backend is offline</h1>
<p>Run X4 Forge: Start Local Backend for a managed sidecar. For an attached backend, start it in its owning host and open Studio.</p></body></html>`;
}

async function restoreStudioPanel(context: vscode.ExtensionContext, restoredPanel: vscode.WebviewPanel): Promise<void> {
  const finish = beginNativeOperation('native.panel.open');
  let outcome: ForgePerformanceOutcome = 'ok';
  try {
    restoredPanel.webview.options = { enableScripts: true };
    const panelKey = trackStudioPanel(context, restoredPanel);
    try {
      await ensureBackend(context);
      if (studioPanels.get(panelKey) !== restoredPanel) {
        outcome = 'superseded';
        return;
      }
      restoredPanel.reveal(undefined, true);
    } catch (error) {
      outcome = 'error';
      const message = `Could not restore the X4 Forge Studio panel: ${error instanceof Error ? error.message : String(error)}`;
      if (studioPanels.get(panelKey) !== restoredPanel) {
        log(`ERROR: ${message}`);
        return;
      }
      showBackendError(message);
      try {
        restoredPanel.webview.html = offlineStudioHtml();
      } catch (fallbackError) {
        // The host can reject a write before its disposal event reaches this extension.
        log(`ERROR: Could not show the offline Studio panel: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`);
      }
    }
  } catch (error) {
    outcome = 'error';
    throw error;
  } finally {
    finish(outcome);
  }
}

function markStudioBackendOffline(owned: boolean): void {
  panelBinding.reset();
  const message = owned
    ? "Forge backend is offline. Run X4 Forge: Start Local Backend to reconnect."
    : "Forge backend is offline. Start the configured external backend, then open Studio.";
  for (const [key, studioPanel] of studioPanels) {
    const frame = studioFrames.get(key);
    if (frame) void studioPanel.webview.postMessage({ source: "x4forge-native-host", type: "backend-offline", frameId: frame.id, message });
  }
}

async function startLocalBackend(context: vscode.ExtensionContext): Promise<void> {
  const finish = beginNativeOperation('native.command');
  let outcome: ForgePerformanceOutcome = 'ok';
  const generation = backendStopGeneration;
  const saved = context.globalState.get<string>('x4forge.workspaceId') ?? '';
  try {
    const handle = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "X4 Forge: starting local backend…" },
      () => ensureBackend(context, saved),
    );
    assertBackendStartCurrent(generation, handle.child);
    if (handle.debugPort && !handle.workspaceId) {
      void vscode.window.showInformationMessage("X4 Forge: local backend is waiting for the debugger.");
      return;
    }
    void vscode.window.showInformationMessage("X4 Forge: local backend is running.");
  } catch (error) {
    outcome = generation !== backendStopGeneration ? 'superseded' : 'error';
    if (generation === backendStopGeneration) showBackendError(error instanceof Error ? error.message : String(error));
  } finally {
    finish(outcome);
  }
}

async function restartLocalBackend(
  context: vscode.ExtensionContext,
  options: { reason: string; interactive: boolean; recoverIfStopped?: boolean },
): Promise<void> {
  const finish = beginNativeOperation(options.interactive ? 'native.command' : 'native.backend.restart');
  let outcome: ForgePerformanceOutcome = 'ok';
  if (backend && !backend.owned) {
    if (options.interactive) {
      void vscode.window.showInformationMessage(
        "X4 Forge: attached to an externally-run Forge — the extension will not stop or restart it.",
      );
    } else {
      log(`[dev-reload] skipped reload trigger (${options.reason}): attached to an externally-run Forge`);
    }
    finish(outcome);
    return;
  }
  if (!options.interactive && !options.recoverIfStopped && !backend?.owned && !startingChild) {
    log(`[dev-reload] skipped reload trigger (${options.reason}): no owned sidecar is running`);
    finish(outcome);
    return;
  }

  restartTimestamps = [];
  const saved = context.globalState.get<string>('x4forge.workspaceId') ?? '';
  stopOwnedSidecar(options.reason);
  const generation = backendStopGeneration;
  try {
    const runEnsure = () => ensureBackend(context, saved);
    const handle = options.interactive
      ? await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "X4 Forge: restarting local backend…" },
          runEnsure,
        )
      : await runEnsure();
    assertBackendStartCurrent(generation, handle.child);
    log(`local backend restarted at ${handle.baseUrl} (${options.reason})`);
    if (handle.debugPort && !handle.workspaceId) {
      if (options.interactive) {
        void vscode.window.showInformationMessage("X4 Forge: local backend restarted and is waiting for the debugger.");
      }
      return;
    }
    if (options.interactive) {
      void vscode.window.showInformationMessage("X4 Forge: local backend restarted.");
    } else {
      void vscode.window.setStatusBarMessage(`X4 Forge: live backend reloaded on :${handle.port}`, 5000);
    }
  } catch (error) {
    outcome = generation !== backendStopGeneration ? 'superseded' : 'error';
    if (generation === backendStopGeneration) {
      showBackendError(
        `Could not restart local backend: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } finally {
    finish(outcome);
  }
}

async function openStudio(context: vscode.ExtensionContext): Promise<void> {
  const finish = beginNativeOperation('native.panel.open');
  let outcome: ForgePerformanceOutcome = 'ok';
  try {
    syncCanonicalStudioPanel();
    const canonicalPanel = panel;
    if (canonicalPanel) {
      try {
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "X4 Forge: checking backend…" },
          () => ensureBackend(context),
        );
      } catch (err) {
        outcome = 'error';
        showBackendError(err instanceof Error ? err.message : String(err));
        return;
      }
      canonicalPanel.reveal();
      return;
    }
    let handle: BackendHandle;
    try {
      handle = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "X4 Forge: starting backend…" },
        () => ensureBackend(context),
      );
    } catch (err) {
      outcome = 'error';
      showBackendError(err instanceof Error ? err.message : String(err));
      return;
    }

    const createdPanel = vscode.window.createWebviewPanel("x4forge.studio", "X4 Forge Studio", vscode.ViewColumn.One, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });
    trackStudioPanel(context, createdPanel);
    bindStudioPanels(handle);
  } catch (error) {
    outcome = 'error';
    throw error;
  } finally {
    finish(outcome);
  }
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel("X4 Forge");
  initializeNativePerformance();
  const finish = beginNativeOperation('native.activate');
  let outcome: ForgePerformanceOutcome = 'ok';
  try {
    void import("../../src/lib/instanceDiscovery.js")
      .then(({ allowsDiscoveryForMode, pruneDeadInstances }) => {
        if (allowsDiscoveryForMode(process.env.X4_FORGE_MODE)) {
          const pruned = pruneDeadInstances();
          if (pruned > 0) log(`pruned ${pruned} stale discovery record(s) on activation`);
        }
      })
      .catch(() => { /* best-effort activation discovery cleanup */ });
    statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
    nativeDiffProvider = new NativeDiffContentProvider();
    nativeNodeProvider = new NativeNodeFileSystemProvider();
    context.subscriptions.push(
      output,
      statusItem,
      vscode.workspace.registerTextDocumentContentProvider("x4forge-preview", nativeDiffProvider),
      vscode.workspace.registerFileSystemProvider("x4forge-node", nativeNodeProvider, { isCaseSensitive: true, isReadonly: false }),
    );

    const hostMcpApi = detectHostMcpProviderApi(vscode);
    const mcpChangeEmitter = new vscode.EventEmitter<void>();
    context.subscriptions.push(mcpChangeEmitter);
    const shimPath = vscode.Uri.joinPath(context.extensionUri, "mcp", "x4forge-mcp.cjs").fsPath;
    const extVersion = String(context.extension?.packageJSON?.version || "0.0.0");
    mcpRegistration = createMcpRegistrationLifecycle({
      hostSupported: hostMcpApi.supported,
      shimPath,
      extensionVersion: extVersion,
      getNodeCommand: () => cfg().nodePath || "node",
      getIdeWorkspaceSignature: () =>
        computeIdeWorkspaceSignature((vscode.workspace.workspaceFolders || []).map(folder => folder.uri.fsPath)),
      metadataStore: {
        readMetadata: () => context.globalState.get<McpRegistrationMetadataV1>(MCP_METADATA_STORAGE_KEY),
        writeMetadata: async (next) => {
          await context.globalState.update(MCP_METADATA_STORAGE_KEY, next);
        },
      },
      secretVault: {
        readSecret: async () => await context.secrets.get(MCP_SECRET_STORAGE_KEY),
        saveSecret: async (token) => {
          await context.secrets.store(MCP_SECRET_STORAGE_KEY, token);
        },
        removeSecret: async () => {
          await context.secrets.delete(MCP_SECRET_STORAGE_KEY);
        },
      },
      sidecar: {
        peekSidecar: () => backend
          ? {
              owned: backend.owned,
              baseUrl: backend.baseUrl,
              sessionToken: backend.token,
              workspaceId: backend.workspaceId,
              clientId: backend.clientId,
            }
          : null,
        ensureSidecar: async () => {
          const handle = await ensureBackend(context);
          return {
            owned: handle.owned,
            baseUrl: handle.baseUrl,
            sessionToken: handle.token,
            workspaceId: handle.workspaceId,
            clientId: handle.clientId,
          };
        },
        fetchJson: async (url, init) => {
          const res = await fetch(url, {
            method: init?.method || "GET",
            headers: init?.headers,
            body: init?.body,
            redirect: "error",
            signal: AbortSignal.timeout(5_000),
          });
          let body: unknown = null;
          try { body = await res.json(); } catch { /* non-JSON body */ }
          return { ok: res.ok, status: res.status, body };
        },
        createOperationId: () => createActionOperationId(extensionStrongRandomBytes),
      },
      log: line => log(redactMcpSecrets(line)),
      onDidChangeDefinitions: () => mcpChangeEmitter.fire(),
    });
    if (hostMcpApi.supported && hostMcpApi.registerProvider && hostMcpApi.createStdioDefinition) {
      const makeDef = hostMcpApi.createStdioDefinition;
      context.subscriptions.push(
        hostMcpApi.registerProvider(MCP_PROVIDER_ID, {
          onDidChangeMcpServerDefinitions: mcpChangeEmitter.event,
          provideMcpServerDefinitions: () =>
            (mcpRegistration?.provideDefinitions() || []).map(descriptor => makeDef(descriptor)),
          resolveMcpServerDefinition: async () => {
            if (!mcpRegistration) return undefined;
            const resolved = await mcpRegistration.resolveDefinition();
            if (!resolved.ok || !resolved.definition) {
              log(`MCP lazy resolution refused (${resolved.code || "REFUSED"}): ${redactMcpSecrets(resolved.message)}`);
              void vscode.window.showWarningMessage(
                `X4 Forge MCP: ${redactMcpSecrets(resolved.message)}`,
                "Manage Native MCP",
              ).then(pick => pick === "Manage Native MCP" && vscode.commands.executeCommand("x4forge.manageMcpRegistration"));
              return undefined;
            }
            return makeDef(resolved.definition);
          },
        }),
      );
    }
    context.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        void mcpRegistration?.handleWorkspaceAuthorityChange(backend?.workspaceId ?? null);
      }),
    );
    void mcpRegistration.rehydrateOnActivate();

    log(`extension activated (host: ${vscode.env.appName} ${vscode.version})`);
    for (const line of formatIdeCapabilityReport(currentIdeCapabilities())) log(`capability: ${line}`);

    // B50: the Activity Bar launcher view. An empty tree provider makes the view render its
    // `viewsWelcome` buttons (Open Studio / Create Agent Key / Logs / Stop) — a click-to-run
    // entry point so users never need the command palette.
    const emptyLauncher: vscode.TreeDataProvider<vscode.TreeItem> = {
      getChildren: () => [],
      getTreeItem: (e) => e,
    };
    context.subscriptions.push(
      vscode.window.registerTreeDataProvider("x4forge.launcher", emptyLauncher),
      vscode.window.registerWebviewPanelSerializer("x4forge.studio", {
        deserializeWebviewPanel: restoredPanel => restoreStudioPanel(context, restoredPanel),
      }),
    );

    context.subscriptions.push(
      vscode.commands.registerCommand("x4forge.openStudio", () => openStudio(context)),
      vscode.commands.registerCommand("x4forge.startSidecar", () => startLocalBackend(context)),
      vscode.commands.registerCommand("x4forge.restartSidecar", () =>
        restartLocalBackend(context, { reason: "restart command", interactive: true }),
      ),
      vscode.commands.registerCommand("x4forge.showLogs", () => {
        const finishCommand = beginNativeOperation('native.command');
        let commandOutcome: ForgePerformanceOutcome = 'ok';
        try { return output.show(true); }
        catch (error) { commandOutcome = 'error'; throw error; }
        finally { finishCommand(commandOutcome); }
      }),
      vscode.commands.registerCommand("x4forge.showCapabilities", showIdeCapabilities),
      vscode.commands.registerCommand("x4forge.factionMatrix", () => showFactionMatrix()),
      vscode.commands.registerCommand("x4forge.evidencePack", () => createEvidencePack(String(context.extension.packageJSON.version ?? "unknown"))),
      vscode.commands.registerCommand("x4forge.stopSidecar", () => {
        const finishCommand = beginNativeOperation('native.command');
        let commandOutcome: ForgePerformanceOutcome = 'ok';
        try {
          if (stopOwnedSidecar("stop command")) {
            void vscode.window.showInformationMessage("X4 Forge: backend shutdown requested.");
          } else if (backend && !backend.owned) {
            void vscode.window.showInformationMessage(
              "X4 Forge: attached to an externally-run Forge — the extension will not stop it.",
            );
          } else {
            void vscode.window.showInformationMessage("X4 Forge: no managed sidecar is running.");
          }
        } catch (error) {
          commandOutcome = 'error';
          throw error;
        } finally {
          finishCommand(commandOutcome);
        }
      }),
    );

    devReloadWatcher?.dispose();
    devReloadWatcher = createDevReloadWatcher({
      getForgeRoot: () => cfg().forgeRoot,
      onReloadRequested: async (signal) => {
        log(`[dev-reload] reload signal ${signal.reloadId}${signal.head ? ` (${signal.head})` : ""}: ${signal.reason}`);
        await restartLocalBackend(context, {
          reason: `dev reload ${signal.reloadId}`,
          interactive: false,
          recoverIfStopped: signal.recoverIfStopped,
        });
      },
      log: (msg) => log(`[dev-reload] ${msg}`),
    });
    context.subscriptions.push(
      { dispose: () => devReloadWatcher?.dispose() },
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("x4forge.forgeRoot")) {
          devReloadWatcher?.refreshConfiguration();
        }
        if (event.affectsConfiguration("x4forge.problemsIncludeInfoDiagnostics")) {
          for (const doc of vscode.workspace.textDocuments) scheduleLiveValidation(context, doc, 80);
          let idx = 0;
          for (const root of trackedModRoots) scheduleLiveRootValidation(context, root, 120 + (idx++) * 40);
        }
      }),
    );

    // B42: mint a scoped, expiring agent key against the OWNED sidecar and hand it to the
    // user's clipboard — closes the "external agents can't discover the sidecar token" gap.
    context.subscriptions.push(
      vscode.commands.registerCommand("x4forge.createAgentKey", async () => {
        const finishCommand = beginNativeOperation('native.command');
        let commandOutcome: ForgePerformanceOutcome = 'ok';
        try {
          const handle = await ensureBackend(context);
          if (!handle.owned || !handle.token) {
            void vscode.window.showInformationMessage(
              "X4 Forge: attached to an externally-run Forge — create keys in its UI (AGENT API → Agent Keys tab).",
            );
            return;
          }
          const label = await vscode.window.showInputBox({
            prompt: "Key label (which agent is this for?)",
            placeHolder: "e.g. codex-agent",
            validateInput: (v) => (v.trim() ? undefined : "Label required"),
          });
          if (!label) { commandOutcome = 'cancelled'; return; }
          const scope = await vscode.window.showQuickPick(
            [
              { label: "read", description: "reviewed inspection and deterministic analysis routes" },
              { label: "write", description: "guarded authoring / compile / validate / package — no deploys or spend" },
              { label: "deploy", description: "exact deploy / recovery / guarded filesystem / caller-key AI routes; no administration" },
              { label: "all", description: "master agent scope — every route any agent scope may use; no Studio administration" },
            ],
            { placeHolder: "Key scope" },
          );
          if (!scope) { commandOutcome = 'cancelled'; return; }
          const bindingPick = await vscode.window.showQuickPick(
            [
              {
                label: "All workspaces (recommended)",
                description: "Addresses any registered workspace via x-workspace-id; fails closed if x-workspace-id is omitted.",
                binding: 'unbound' as AgentKeyWorkspaceBinding,
              },
              {
                label: "This workspace only",
                description: "Locks key to the currently active Forge workspace.",
                binding: 'bound' as AgentKeyWorkspaceBinding,
              },
            ],
            { placeHolder: "Workspace binding" },
          );
          if (!bindingPick) { commandOutcome = 'cancelled'; return; }
          const authorityMode = await vscode.window.showQuickPick(
            [
              { label: "Preset (recommended)", description: "Follow the current reviewed routes for this scope.", mode: 'preset' as const },
              { label: "Exact capability contract", description: "Freeze exact capability.id@version and effect limits; noncanonical protected routes stop working.", mode: 'exact' as const },
            ],
            { placeHolder: "Authority mode" },
          );
          if (!authorityMode) { commandOutcome = 'cancelled'; return; }
          let capabilityIdentities: string[] | undefined;
          let allowedEffects: string[] | undefined;
          if (authorityMode.mode === 'exact') {
            const optionsResponse = await fetch(`${handle.baseUrl}/api/agent/keys`, {
              headers: backendApiHeaders(handle),
            });
            const optionsData = (await optionsResponse.json()) as {
              error?: string;
              capabilityOptions?: Array<{
                identity: string;
                title: string;
                effects: string[];
                agentScopes: string[];
              }>;
              effectOptions?: string[];
            };
            if (!optionsResponse.ok) throw new Error(optionsData.error || `HTTP ${optionsResponse.status}`);
            const eligible = (optionsData.capabilityOptions || []).filter(option =>
              scope.label === 'all' ? option.agentScopes.length > 0 : option.agentScopes.includes(scope.label));
            const pickedCapabilities = await vscode.window.showQuickPick(
              eligible.map(option => ({
                label: option.title,
                description: option.identity,
                detail: `effects: ${option.effects.join(', ')}`,
                identity: option.identity,
                effects: option.effects,
                picked: true,
              })),
              {
                canPickMany: true,
                placeHolder: "Exact protected capabilities (none = public capabilities only)",
                title: "Contract-only key: protected legacy Agent API routes will be denied",
              },
            );
            if (!pickedCapabilities) { commandOutcome = 'cancelled'; return; }
            capabilityIdentities = pickedCapabilities.map(option => option.identity).sort();
            const selectedEffectSet = new Set(pickedCapabilities.flatMap(option => option.effects));
            const pickedEffects = await vscode.window.showQuickPick(
              (optionsData.effectOptions || []).filter(effect => selectedEffectSet.has(effect)).map(effect => ({ label: effect, picked: true })),
              {
                canPickMany: true,
                placeHolder: "Allowed effects (removing one blocks every selected capability that requires it)",
                title: "Every effect required by a capability must remain allowed",
              },
            );
            if (!pickedEffects) { commandOutcome = 'cancelled'; return; }
            allowedEffects = (optionsData.effectOptions || []).filter(effect => pickedEffects.some(item => item.label === effect));
            const confirmed = await vscode.window.showWarningMessage(
              `Create a contract-only ${scope.label} key with ${capabilityIdentities.length} protected capabilit${capabilityIdentities.length === 1 ? 'y' : 'ies'}? ` +
              "Noncanonical protected Agent API routes will be denied. Public localhost reads remain public. Change this later by revoking and recreating the key.",
              { modal: true },
              "Create contract-only key",
            );
            if (confirmed !== "Create contract-only key") { commandOutcome = 'cancelled'; return; }
          }
          const ttl = await vscode.window.showQuickPick(
            [
              { label: "1h", description: "expires in 1 hour" },
              { label: "24h", description: "expires in 24 hours" },
              { label: "7d", description: "expires in 7 days" },
              { label: "30d", description: "expires in 30 days" },
              { label: "never", description: "never expires (revoke manually)" },
            ],
            { placeHolder: "Key lifetime" },
          );
          if (!ttl) { commandOutcome = 'cancelled'; return; }
          const requestedAuthority: RequestedAgentKeyAuthority = authorityMode.mode === 'exact'
            ? { authorityMode: 'exact', capabilityIdentities: capabilityIdentities || [], allowedEffects: allowedEffects || [], workspaceBinding: bindingPick.binding }
            : { authorityMode: 'preset', workspaceBinding: bindingPick.binding };
          const res = await fetch(`${handle.baseUrl}/api/agent/keys`, {
            method: "POST",
            headers: freshActionOperationHeaders(backendApiHeaders(handle, true)),
            body: JSON.stringify({
              label: label.trim(), scope: scope.label, ttl: ttl.label,
              ...requestedAuthority,
            }),
          });
          const data = (await res.json()) as {
            token?: string;
            error?: string;
            record?: {
              id?: string;
              workspaceId?: unknown;
              workspaceBinding?: unknown;
              authorityMode?: string;
              capabilityConstraint?: { capabilityIdentities?: unknown; allowedEffects?: unknown };
            };
          };
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          const token = typeof data.token === 'string' ? data.token : '';
          const tokenPresent = token.length > 0;
          const authorityMatches = createdAgentKeyMatchesRequestedAuthority(requestedAuthority, data.record);
          if (!tokenPresent || !authorityMatches) {
            const keyId = typeof data.record?.id === 'string' ? data.record.id : '';
            let revoked = false;
            if (keyId) {
              try {
                const revoke = await fetch(`${handle.baseUrl}/api/agent/keys/revoke`, {
                  method: 'POST',
                  headers: freshActionOperationHeaders(backendApiHeaders(handle, true)),
                  body: JSON.stringify({ id: keyId }),
                });
                revoked = revoke.ok;
              } catch { /* reported below as an active-key hazard */ }
            }
            throw new Error(
              `Forge did not confirm the requested ${requestedAuthority.authorityMode} key authority; no token was copied. ` +
              (revoked
                ? 'The mismatched key was revoked automatically.'
                : `Automatic revocation failed${keyId ? ` for ${keyId}` : ' because no key id was returned'}; the key may still be active and must be revoked in Studio.`),
            );
          }
          await vscode.env.clipboard.writeText(token);
          log(`agent key created: label="${label.trim()}" scope=${scope.label} binding=${bindingPick.binding} ttl=${ttl.label} authority=${requestedAuthority.authorityMode === 'exact' ? `contract-only:${capabilityIdentities?.length || 0}` : 'preset'}`);
          log(`  endpoint: ${handle.baseUrl}/api  ·  header: Authorization: Bearer <key on your clipboard>${bindingPick.binding === 'unbound' ? '  ·  also pass x-workspace-id: <target>' : ''}`);
          void vscode.window
            .showInformationMessage(
              `X4 Forge: key "${label.trim()}" (${scope.label}, ${bindingPick.binding}, ${ttl.label}${requestedAuthority.authorityMode === 'exact' ? ', contract-only' : ', preset'}) copied to clipboard — it will not be shown again. Endpoint: ${handle.baseUrl}`,
              "Show Logs",
            )
            .then((pick) => pick === "Show Logs" && output.show(true));
        } catch (err) {
          commandOutcome = 'error';
          showBackendError(`Could not create agent key: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          finishCommand(commandOutcome);
        }
      }),
    );

    // Problems-panel projection is continuous: the sidecar's FULL validator stack runs
    // for open/change/save events and the extension only projects its one-referee result.
    diagCollection = vscode.languages.createDiagnosticCollection("x4forge");
    context.subscriptions.push(
      diagCollection,
      vscode.commands.registerCommand("x4forge.openModFolder", () => openModFolder(context)),
      vscode.commands.registerCommand("x4forge.manageMcpRegistration", () => manageMcpRegistration(context)),
      vscode.commands.registerCommand("x4forge.copyMcpConfig", () => copyMcpConfig(context)),
      vscode.commands.registerCommand("x4forge.refreshAgentBrief", () => refreshAgentBrief(context)),
      vscode.commands.registerCommand("x4forge.generateProof", () => generateProof(context)),
      vscode.commands.registerCommand("x4forge.checkModConflicts", () => checkModConflicts(context)),
      vscode.commands.registerCommand("x4forge.saveSelectionToPatternLibrary", () => saveSelectionToPatternLibrary(context)),
    );
    registerLangProviders(context);
    registerNavProviders(context);
    registerX4IdeFeaturesHost(context, modRootFor);
    registerWorkspaceScriptSymbols(context, modRootFor, LIVE_FILE_LIMIT, () => beginNativeOperation("native.provider.read"), () => {
      const handle = backend;
      if (!handle?.owned || !handle.token) return undefined;
      const token = handle.token;
      const readRoot = async (view: "game-root" | "filesystem-root", field: "x4GamePath" | "filesystemPath") => {
        const response = await fetch(`${handle.baseUrl}/api/schema/config?view=${view}`, {
          headers: { Authorization: `Bearer ${token}` },
          redirect: "error",
          signal: AbortSignal.timeout(1_500),
        });
        if (!response.ok) throw new Error("The configured Forge reference root is unavailable.");
        const value = await response.json() as { resolved?: Record<string, unknown> };
        const root = value.resolved?.[field];
        return typeof root === "string" ? root : undefined;
      };
      return {
        owner: handle,
        readGameRoot: () => readRoot("game-root", "x4GamePath"),
        readInstalledRoot: () => readRoot("filesystem-root", "filesystemPath"),
        async readScriptOrigins(logical) {
          const query = new URLSearchParams({ view: "script-symbol-origins", compact: "1", path: logical });
          const response = await fetch(`${handle.baseUrl}/api/reference/effective-file?${query}`, {
            headers: { Authorization: `Bearer ${token}` },
            redirect: "error",
            signal: AbortSignal.timeout(900),
          });
          if (!response.ok) throw new Error("The effective Forge script origins are unavailable.");
          return response.json();
        },
        async readPage(domain, offset, limit) {
          const query = new URLSearchParams({ observe: "1", domain, extension: ".xml", offset: String(offset), limit: String(limit) });
          const response = await fetch(`${handle.baseUrl}/api/reference/manifest?${query}`, {
            headers: { Authorization: `Bearer ${token}` },
            redirect: "error",
            signal: AbortSignal.timeout(1_500),
          });
          if (!response.ok) throw new Error("The prepared Forge reference inventory is unavailable.");
          return response.json();
        },
      };
    }, log);
    registerMdRenameCommand(context, modRootFor, LIVE_FILE_LIMIT, () => beginNativeOperation("native.provider.write"));
    propertyCorrection = registerPropertyCorrection(context, LIVE_FILE_LIMIT, modRootFor, () => beginNativeOperation("native.provider.write"));
    registerTwoWayEditing(context);

    // Opt-in convenience (x4forge.autoOpen): open the studio once the workspace loads.
    // Only ever runs in trusted workspaces — the manifest disables the extension
    // entirely when untrusted, so activate() is not called there.
    if (cfg().autoOpen) {
      log("x4forge.autoOpen is set — opening the studio");
      void openStudio(context);
    }
  } catch (error) {
    outcome = 'error';
    throw error;
  } finally {
    finish(outcome);
  }
}

// ---------------------------------------------------------------------------
// B56s1 — Problems-panel projection (see docs/plans/2026-07-17-ide-native-forge.md)
// ---------------------------------------------------------------------------

let diagCollection: vscode.DiagnosticCollection | null = null;

const DIAG_SEVERITY: Record<string, vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  info: vscode.DiagnosticSeverity.Information,
};

// ---------------------------------------------------------------------------
// B56s2 — mod workspace as a real IDE folder (read-mostly phase A; the canvas/server
// remains the writer of generated files — dual-writer editing is a later, gated decision)
// ---------------------------------------------------------------------------

async function openModFolder(context: vscode.ExtensionContext): Promise<void> {
  const finish = beginNativeOperation('native.command');
  let outcome: ForgePerformanceOutcome = 'ok';
  try {
    const handle = await ensureBackend(context);
    if (!handle.owned || !handle.token) {
      void vscode.window.showInformationMessage(
        "X4 Forge: attached to an externally-run Forge — open its mod workspace folder manually (the extension holds no credential to read that Forge's settings).",
      );
      return;
    }
    const res = await fetch(`${handle.baseUrl}/api/schema/config`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    const data = (await res.json()) as { resolved?: { modWorkspacePath?: string }; config?: { modWorkspacePath?: string }; error?: string };
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    const root = (data.resolved?.modWorkspacePath || data.config?.modWorkspacePath || "").trim();
    if (!root || !fs.existsSync(root)) {
      void vscode.window.showWarningMessage(
        "X4 Forge: no Mod Workspace folder is configured (or it does not exist). Set it in the studio: Settings → Directory Settings.",
      );
      return;
    }
    const mods = listModFolders(root);
    if (!mods.length) {
      void vscode.window.showInformationMessage(`X4 Forge: the Mod Workspace (${root}) has no mod folders yet.`);
      return;
    }
    const pick = mods.length === 1
      ? mods[0]
      : await vscode.window.showQuickPick(mods, { placeHolder: "Mod folder to open as an IDE workspace folder" });
    if (!pick) { outcome = 'cancelled'; return; }
    const modPath = path.join(root, pick);
    writeRecommendations(modPath);
    // B57s1: the folder describes itself to any resident agent.
    try { await writeAgentBrief(context, modPath, pick); } catch (err) {
      log(`agent brief skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
    // B56s5 (DEFAULT-OFF): per-file xml.fileAssociations to the game's own XSDs, only for
    // plain-rooted files of corpus-proven domains — never for <diff> patches or wares/jobs.
    if (cfg().writeXmlAssociations) {
      try {
        const regRes = await fetch(`${handle.baseUrl}/api/agent/schema-registry`);
        const reg = (await regRes.json()) as { domains?: Array<{ domain: string; path: string }> };
        const xsds: Record<string, string> = {};
        for (const d of reg.domains || []) xsds[d.domain] = d.path;
        const assoc = buildXmlAssociations(modPath, xsds);
        const written = writeXmlAssociations(modPath, assoc);
        log(written ? `xml.fileAssociations written for ${assoc.length} plain-rooted file(s)` : "no association-eligible files found");
      } catch (err) {
        log(`xml.fileAssociations skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const uri = vscode.Uri.file(modPath);
    const already = vscode.workspace.workspaceFolders?.some((f) => f.uri.fsPath.toLowerCase() === modPath.toLowerCase());
    if (!already) {
      vscode.workspace.updateWorkspaceFolders(vscode.workspace.workspaceFolders?.length ?? 0, 0, {
        uri,
        name: `X4 Mod: ${pick}`,
      });
    }
    log(`opened mod folder as workspace folder: ${modPath} (recommendations written)`);
    scheduleLiveRootValidation(context, modPath, 80);
    void vscode.window.setStatusBarMessage(`X4 Forge: "${pick}" added to the workspace — explorer, search, and git now see it.`, 8000);
  } catch (err) {
    outcome = 'error';
    showBackendError(`Open Mod Folder failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    finish(outcome);
  }
}

// ---------------------------------------------------------------------------
// B56s3 — X4 IntelliSense: completion + hover providers over the sidecar's public
// /api/agent/lang/* endpoints. The extension never owns vocabulary — it projects the
// same schema/census/semantics truth the studio uses (one-referee rule). Providers
// degrade silently (empty results) when no sidecar answers.
// ---------------------------------------------------------------------------

const LANG_CACHE_TTL_MS = 30_000;
let langCache: { owner: BackendHandle; entries: Map<string, { at: number; data: unknown }> } | undefined;

/** A file participates in X4 IntelliSense when it lives under a known mod root. */
function modRootFor(fsPath: string): string | null {
  const absolute = path.resolve(fsPath);
  const folders = [...(vscode.workspace.workspaceFolders || [])]
    .filter((folder) => {
      const rel = path.relative(folder.uri.fsPath, absolute);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    })
    .sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length);
  for (const folder of folders) {
    const boundary = path.resolve(folder.uri.fsPath);
    let cursor = path.dirname(absolute);
    try { if (fs.existsSync(absolute) && fs.statSync(absolute).isDirectory()) cursor = absolute; } catch { /* use parent */ }
    while (true) {
      if (fs.existsSync(path.join(cursor, "content.xml"))) return cursor;
      if (cursor.toLowerCase() === boundary.toLowerCase()) break;
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    // Newly scaffolded folders may not have content.xml until their first canvas compile.
    if (folder.name.startsWith("X4 Mod: ")) return boundary;
  }
  return null;
}

async function langGet<T>(route: "complete" | "attrs" | "hover", params: Record<string, string>,
  { fresh = false } = {}): Promise<T | null> {
  const owner = backend;
  if (!owner) return null; // never spawn a sidecar from a keystroke
  const cache = fresh ? undefined : langCache?.owner === owner ? langCache : (langCache = { owner, entries: new Map() });
  const qs = new URLSearchParams(params).toString();
  const key = `${route}?${qs}`;
  const hit = cache?.entries.get(key);
  if (hit && Date.now() - hit.at < LANG_CACHE_TTL_MS) return hit.data as T;
  try {
    const res = await fetchWithTimeout(`${owner.baseUrl}/api/agent/lang/${route}?${qs}`, 3000,
      fresh ? { cache: "no-store" } : undefined);
    if (!res || !res.ok) return null;
    const data = (await res.json()) as T;
    if (backend !== owner || (cache && langCache !== cache)) return null;
    if (cache) {
      cache.entries.set(key, { at: Date.now(), data });
      if (cache.entries.size > 200) cache.entries.delete(cache.entries.keys().next().value as string);
    }
    return data;
  } catch {
    return null;
  }
}

function relModPath(root: string, fsPath: string): string {
  return path.relative(root, fsPath).replace(/\\/g, "/");
}

interface ReferenceCompletionPayload {
  label: string;
  kind: "Element" | "Attribute" | "Enum" | "Reference" | "Property" | "Function";
  detail?: string;
  insertText: string;
  replaceRange?: { start: number; end: number };
  documentation?: string;
  sortText?: string;
}

interface ReferenceHoverPayload {
  kind: "element" | "attribute" | "property" | "function" | "reference";
  label: string;
  signature: string;
  documentation?: string;
  detail?: string;
}

interface EditorTextHoverPayload {
  kind: "text";
  page: number;
  id: number;
  start: number;
  end: number;
  localArguments?: Array<{ name: string; start: number; end: number }>;
  values: Array<{
    language: number;
    scope: "workspace" | "reference";
    status: "found" | "ambiguous" | "missing" | "unavailable" | "unresolved";
    reason?: string;
    text?: string;
    authored?: string;
    source?: { file: string; line: number; column: number };
    sources?: Array<{ file: string; line: number; column: number }>;
  }>;
}

function textHoverLanguages(uri: vscode.Uri): readonly [number, number] {
  const settings = vscode.workspace.getConfiguration("x4forge", uri);
  const preferred = settings.get<number>("textHoverLanguage", 44);
  const alternate = settings.get<number>("textHoverAlternateLanguage", 0);
  const language = Number.isInteger(preferred) && preferred >= 1 && preferred <= 999 ? preferred : 44;
  const second = Number.isInteger(alternate) && alternate >= 1 && alternate <= 999 && alternate !== language ? alternate : 0;
  return [language, second];
}

function renderTextHover(hover: EditorTextHoverPayload, document: vscode.TextDocument): vscode.MarkdownString {
  const result = new vscode.MarkdownString();
  result.appendText(`{${hover.page}, ${hover.id}}`);
  for (const local of hover.localArguments ?? []) {
    const position = document.positionAt(local.start);
    result.appendMarkdown("\n\n");
    result.appendText(`Local ${local.name} is set on line ${position.line + 1}.`);
  }
  for (const value of hover.values) {
    result.appendMarkdown("\n\n");
    result.appendText(`${value.scope === "workspace" ? "Saved workspace" : "Reference corpus"} · language ${value.language}`);
    result.appendMarkdown("\n\n");
    if (value.status === "found") result.appendText(value.text === "" ? "(blank text)" : value.text ?? "(text unavailable)");
    else if (value.status === "unresolved") {
      result.appendText("Unresolved text");
      if (value.authored) {
        result.appendMarkdown("\n\n");
        result.appendText(value.authored);
      }
    } else if (value.status === "missing") result.appendText("Text entry missing");
    else if (value.status === "ambiguous") result.appendText("Multiple definitions");
    else result.appendText(value.reason === "language-unavailable" ? "Language unavailable" : "Incomplete text coverage");
    for (const source of value.sources ?? (value.source ? [value.source] : [])) {
      result.appendMarkdown("\n\n");
      result.appendText(`${source.file}:${source.line}:${source.column}`);
    }
  }
  return result;
}

async function referenceLanguagePost<T>(
  route: "complete" | "hover", body: Record<string, unknown>, handle = backend, addressWorkspace = false,
): Promise<T | null> {
  if (!handle?.token) return null; // attach mode has no credential; legacy public GET remains the fallback
  try {
    const headers = addressWorkspace ? backendApiHeaders(handle, true)
      : { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" };
    const response = await fetchWithTimeout(`${handle.baseUrl}/api/reference/${route}`, 3000, {
      method: "POST",
      headers: freshActionOperationHeaders(headers),
      body: JSON.stringify(body),
    });
    if (!response?.ok) return null;
    return await response.json() as T;
  } catch { return null; }
}

function completionKind(kind: ReferenceCompletionPayload["kind"]): vscode.CompletionItemKind {
  switch (kind) {
    case "Element": return vscode.CompletionItemKind.Class;
    case "Attribute": return vscode.CompletionItemKind.Property;
    case "Enum": return vscode.CompletionItemKind.EnumMember;
    case "Reference": return vscode.CompletionItemKind.Reference;
    case "Function": return vscode.CompletionItemKind.Method;
    default: return vscode.CompletionItemKind.Field;
  }
}

function captureEditorOrderSiblings(root: string, caller: vscode.TextDocument) {
  const directory = path.join(root, "aiscripts");
  const siblings = () => {
    // Closing a tab can leave its TextDocument loaded in the extension host.
    const editorPaths = new Set<string>();
    for (const group of vscode.window.tabGroups.all) {
      for (const { input } of group.tabs) {
        const uri = input instanceof vscode.TabInputText ? input.uri
          : input instanceof vscode.TabInputTextDiff ? input.modified : undefined;
        if (uri?.scheme !== "file") continue;
        const relative = path.relative(directory, uri.fsPath);
        editorPaths.add(process.platform === "win32" ? relative.toLowerCase() : relative);
      }
    }
    const open = openXmlDirectoryDocuments(directory);
    for (const [name, item] of open) {
      if (item.document === caller || !editorPaths.has(name)) open.delete(name);
    }
    return open;
  };
  const before = siblings();
  if (before.size > MAX_EDITOR_ORDER_FILES) return undefined;
  try {
    let remaining = MAX_EDITOR_ORDER_BYTES;
    const files = [];
    for (const { document } of before.values()) {
      const file = document.uri.fsPath;
      const info = fs.lstatSync(file);
      if (!info.isFile() || info.nlink !== 1 || path.relative(file, fs.realpathSync.native(file)) !== "") return undefined;
      const content = document.getText();
      remaining -= Buffer.byteLength(content, "utf8");
      if (remaining < 0) return undefined;
      files.push({ path: relModPath(root, file), content });
    }
    const editorOrderFiles = parseEditorOrderFiles(files);
    if (!editorOrderFiles) return undefined;
    return {
      files: editorOrderFiles,
      isCurrent: () => {
        const current = siblings();
        return current.size === before.size && [...before].every(([name, item]) => {
          const candidate = current.get(name);
          return candidate?.document === item.document && candidate.version === item.version;
        });
      },
    };
  } catch {
    return undefined;
  }
}

function registerLangProviders(context: vscode.ExtensionContext): void {
  const selector: vscode.DocumentSelector = [
    { scheme: "file", pattern: "**/*.xml" },
    { scheme: "x4forge-node", language: "xml" },
  ];

  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(selector, {
      async provideCompletionItems(doc, pos, token) {
        const finish = beginNativeOperation('native.provider.read');
        let outcome: ForgePerformanceOutcome = 'ok';
        try {
          const completionVersion = doc.version;
          const isDocumentCurrent = () => !token.isCancellationRequested && !doc.isClosed && doc.version === completionVersion;
          if (!isDocumentCurrent()) return undefined;
          const nodeDocument = doc.uri.scheme === 'x4forge-node';
          const root = nodeDocument ? null : modRootFor(doc.uri.fsPath);
          if (!nodeDocument && !root) return undefined;
          const text = doc.getText();
          const callKind = root && editorCallKind(root, doc);
          if (root && callKind) {
            const help = callKind === "aiscripts"
              ? await provideAuthoredAiScriptCallHelp(root, doc, doc.offsetAt(pos), token, LIVE_FILE_LIMIT, "completion")
              : await editorMdCallHelp(root, doc, pos, token, "completion");
            if (!isDocumentCurrent()) return undefined;
            if (help?.nameRange) {
              const range = new vscode.Range(doc.positionAt(help.nameRange.start), doc.positionAt(help.nameRange.end));
              return help.unsupplied.map((parameter, index) => {
                const item = new vscode.CompletionItem(parameter.name, vscode.CompletionItemKind.Variable);
                item.range = range;
                item.insertText = parameter.name.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
                  .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
                item.detail = callParameterDetail(parameter);
                item.documentation = parameter.comment;
                item.sortText = String(index).padStart(5, "0");
                return item;
              });
            }
          }
          const ctx = xmlCursorContext(text, doc.offsetAt(pos));
          const file = nodeDocument ? 'md/x4forge-node-selection.xml' : relModPath(root!, doc.uri.fsPath);
          const rootHint = ctx.rootTag || "";

          const cursorOffset = doc.offsetAt(pos);
          const completionBackend = backend;
          const completionWorkspace = completionBackend?.workspaceId;
          const completionClient = completionBackend?.clientId;
          const completionToken = completionBackend?.token;
          const orderSourceRoot = root && completionToken && ctx.inTag === "create_order" && ctx.inAttrValue === "id"
            ? root : undefined;
          const editorOrders = orderSourceRoot ? captureEditorOrderSiblings(orderSourceRoot, doc) : undefined;
          const isCurrent = () => isDocumentCurrent() && backend === completionBackend
            && completionBackend?.workspaceId === completionWorkspace && completionBackend?.clientId === completionClient
            && completionBackend?.token === completionToken && (!editorOrders || editorOrders.isCurrent());
          const modern = await referenceLanguagePost<ReferenceCompletionPayload[]>("complete", {
            path: file,
            content: text,
            line: pos.line,
            column: pos.character,
            // If capture failed, keep canonical suggestions without reviving any saved sibling ID.
            ...(orderSourceRoot ? {
              editorSourceRoot: editorOrders ? orderSourceRoot : undefined,
              editorOrderFiles: editorOrders?.files ?? [],
            } : {}),
          }, completionBackend, true);
          if (!isCurrent()) return undefined;
          if (modern !== null) {
            if (!modern.length) return undefined;
            return modern.flatMap((payload, index) => {
              const item = new vscode.CompletionItem(payload.label, completionKind(payload.kind));
              item.detail = payload.detail;
              if (payload.replaceRange !== undefined) {
                const span = payload.replaceRange;
                if (!span || !Number.isInteger(span.start) || !Number.isInteger(span.end)
                  || span.start < 0 || span.start > cursorOffset || span.end < cursorOffset || span.end > text.length) return [];
                const range = new vscode.Range(doc.positionAt(span.start), doc.positionAt(span.end));
                if (!range.isSingleLine || !range.contains(pos)) return [];
                item.range = range;
                item.insertText = payload.insertText;
              } else {
                item.insertText = new vscode.SnippetString(payload.insertText);
              }
              item.sortText = payload.sortText || String(index).padStart(5, "0");
              if (payload.documentation) item.documentation = new vscode.MarkdownString(payload.documentation);
              return [item];
            });
          }

          if (ctx.elementStart && ctx.parentTag) {
            const data = await langGet<{ items: Array<{ tag: string; curated: boolean; requiredAttrs: string[]; summary?: string }> }>(
              "complete", { file, parent: ctx.parentTag, root: rootHint });
            if (!isCurrent() || !data?.items?.length) return undefined;
            return data.items.map((it, i) => {
              const item = new vscode.CompletionItem(it.tag, vscode.CompletionItemKind.Class);
              item.sortText = `${it.curated ? "0" : "1"}${String(i).padStart(4, "0")}`;
              item.detail = [it.curated ? "curated" : "", it.summary || ""].filter(Boolean).join(" · ") || undefined;
              if (it.requiredAttrs.length) {
                const attrs = it.requiredAttrs.map((a, n) => `${a}="$${n + 1}"`).join(" ");
                item.insertText = new vscode.SnippetString(`${it.tag} ${attrs}`);
                item.documentation = `Required: ${it.requiredAttrs.join(", ")}`;
              }
              return item;
            });
          }

          if (ctx.inTag && ctx.inAttrValue) {
            const data = await langGet<{ attrs: Array<{ name: string; enumValues?: string[] }> }>(
              "attrs", { file, tag: ctx.inTag, root: rootHint });
            if (!isCurrent()) return undefined;
            const enums = data?.attrs?.find((a) => a.name === ctx.inAttrValue)?.enumValues;
            if (!enums?.length) return undefined;
            return enums.map((v) => new vscode.CompletionItem(v, vscode.CompletionItemKind.EnumMember));
          }

          if (ctx.inTag) {
            const data = await langGet<{ attrs: Array<{ name: string; required: boolean; type?: string }> }>(
              "attrs", { file, tag: ctx.inTag, root: rootHint });
            if (!isCurrent() || !data?.attrs?.length) return undefined;
            return data.attrs.map((a, i) => {
              const item = new vscode.CompletionItem(a.name, vscode.CompletionItemKind.Property);
              item.sortText = `${a.required ? "0" : "1"}${String(i).padStart(4, "0")}`;
              item.detail = `${a.required ? "required" : "optional"}${a.type ? ` · ${a.type}` : ""}`;
              item.insertText = new vscode.SnippetString(`${a.name}="$1"`);
              return item;
            });
          }
          return undefined;
        } catch (error) {
          outcome = 'error';
          throw error;
        } finally {
          finish(outcome);
        }
      },
    }, "<", " ", "\"", "'", "."),

    vscode.languages.registerHoverProvider([...selector, { scheme: "file", language: "lua" }], {
      async provideHover(doc, pos, token) {
        const finish = beginNativeOperation('native.provider.read');
        let outcome: ForgePerformanceOutcome = 'ok';
        try {
          const nodeDocument = doc.uri.scheme === 'x4forge-node';
          const root = nodeDocument ? null : modRootFor(doc.uri.fsPath);
          if (!nodeDocument && !root) return undefined;
          const file = nodeDocument ? 'md/x4forge-node-selection.xml' : relModPath(root!, doc.uri.fsPath);
          const lua = /\.(lua|xpl)$/i.test(file);
          if (token.isCancellationRequested) return undefined;
          const handle = backend;
          const workspaceId = handle?.workspaceId;
          const clientId = handle?.clientId;
          const backendToken = handle?.token;
          const version = doc.version;
          const [textLanguage, textAlternateLanguage] = textHoverLanguages(doc.uri);
          const content = doc.getText();
          const isCurrent = () => {
            if (token.isCancellationRequested || doc.isClosed || doc.version !== version || backend !== handle
              || handle?.workspaceId !== workspaceId || handle?.clientId !== clientId || handle?.token !== backendToken) return false;
            const [current, currentAlternate] = textHoverLanguages(doc.uri);
            return current === textLanguage && currentAlternate === textAlternateLanguage;
          };
          if (root && editorCallKind(root, doc) === "aiscripts") {
            const help = await provideAuthoredAiScriptCallHelp(root, doc, doc.offsetAt(pos), token, LIVE_FILE_LIMIT, "hover");
            if (!isCurrent()) return undefined;
            if (help?.parameter && help.parameterLocation && help.nameRange) {
              const { parameter, parameterLocation } = help;
              const markdown = new vscode.MarkdownString();
              markdown.appendText(parameter.name + " (parameter of " + help.name + ")\n\n");
              if (parameter.comment) markdown.appendText(parameter.comment + "\n\n");
              markdown.appendText(callParameterDetail(parameter) + "\n\n"
                + path.relative(root, parameterLocation.file) + ":" + (parameterLocation.start.line + 1));
              const range = new vscode.Range(doc.positionAt(help.nameRange.start), doc.positionAt(help.nameRange.end));
              return new vscode.Hover(markdown, range);
            }
          }
          const modern = await referenceLanguagePost<ReferenceHoverPayload | EditorTextHoverPayload>("hover", {
            path: file,
            content,
            line: pos.line,
            column: pos.character,
            textLanguage,
            ...(textAlternateLanguage ? { textAlternateLanguage } : {}),
            ...(root ? { textSourceRoot: root } : {}),
          }, handle, true);
          if (!isCurrent()) return undefined;
          if (modern?.kind === "text") {
            if (!Number.isInteger(modern.start) || !Number.isInteger(modern.end) || modern.start < 0
              || modern.end <= modern.start || modern.end > content.length) return undefined;
            const range = new vscode.Range(doc.positionAt(modern.start), doc.positionAt(modern.end));
            return new vscode.Hover(renderTextHover(modern, doc), range);
          }
          if (lua) return undefined;
          if (modern) {
            const modernRange = doc.getWordRangeAtPosition(pos, /[A-Za-z_][\w.:-]*/);
            const markdown = new vscode.MarkdownString();
            markdown.appendCodeblock(modern.signature, "x4");
            if (modern.documentation) markdown.appendMarkdown(`\n${modern.documentation}\n`);
            if (modern.detail) markdown.appendMarkdown(`\n_${modern.detail}_`);
            return new vscode.Hover(markdown, modernRange);
          }
          const range = doc.getWordRangeAtPosition(pos, /[A-Za-z_][\w.:-]*/);
          if (!range) return undefined;
          const word = doc.getText(range);
          const before = doc.getText(new vscode.Range(range.start.with(undefined, Math.max(0, range.start.character - 2)), range.start));
          if (!before.includes("<")) return undefined; // hover element names only
          const ctx = xmlCursorContext(doc.getText(), doc.offsetAt(range.start));
          const data = await langGet<{ known: boolean; summary?: string; requiredAttrs: string[]; attrCount: number; semantics?: { description?: string; risk?: string; note?: string } }>(
            "hover", { file, tag: word, root: ctx.rootTag || "" });
          if (!isCurrent() || !data?.known) return undefined;
          const md = new vscode.MarkdownString();
          md.appendMarkdown(`**\`<${word}>\`**${data.summary ? ` — ${data.summary}` : ""}\n\n`);
          if (data.semantics?.description) md.appendMarkdown(`${data.semantics.description}\n\n`);
          if (data.requiredAttrs.length) md.appendMarkdown(`Required: ${data.requiredAttrs.map((a) => `\`${a}\``).join(", ")}\n\n`);
          if (data.semantics?.risk && data.semantics.risk !== "none") md.appendMarkdown(`Risk: ${data.semantics.risk}\n\n`);
          if (data.semantics?.note) md.appendMarkdown(`_${data.semantics.note}_\n`);
          md.appendMarkdown(`\n*x4forge · ${data.attrCount} attribute(s) declared*`);
          return new vscode.Hover(md, range);
        } catch (error) {
          outcome = 'error';
          throw error;
        } finally {
          finish(outcome);
        }
      },
    }),
  );
}

// ---------------------------------------------------------------------------
// B56s4 + #31 (Kimi R21) — Native opt-in MCP lifecycle + non-secret manual fallback.
// We never write into another tool's external configuration files; native mode uses
// the IDE's McpServerDefinitionProvider + context.secrets, and manual mode copies a
// secret-free placeholder snippet only on explicit user action.
// ---------------------------------------------------------------------------

async function copyMcpConfig(context: vscode.ExtensionContext): Promise<void> {
  const finish = beginNativeOperation('native.command');
  let outcome: ForgePerformanceOutcome = 'ok';
  try {
    let handle: BackendHandle | null = backend;
    if (!handle) {
      try {
        handle = await ensureBackend(context);
      } catch {
        handle = null;
      }
    }
    const shimPath = vscode.Uri.joinPath(context.extensionUri, "mcp", "x4forge-mcp.cjs").fsPath;
    const bootstrapPath = vscode.Uri.joinPath(context.extensionUri, "out", "mcp-bootstrap.js").fsPath;
    const configuredForgeRoot = cfg().forgeRoot.trim();
    const jsonText = buildManualMcpConfigFallback({
      shimPath,
      bootstrapPath,
      storageDir: context.globalStorageUri.fsPath,
      ...(configuredForgeRoot ? { forgeRoot: configuredForgeRoot } : {}),
      baseUrl: handle?.baseUrl || cfg().attachUrl || "http://127.0.0.1:3000",
      workspaceId: handle?.workspaceId || mcpRegistration?.getStatus().boundWorkspaceId || null,
      nodeCommand: cfg().nodePath || "node",
    });
    await vscode.env.clipboard.writeText(jsonText);
    log(`MCP manual fallback config copied (shim: ${shimPath}, url: ${handle?.baseUrl || "lazy"})`);
    void vscode.window.showInformationMessage(
      "X4 Forge: placeholder MCP server config copied to clipboard (no live key included). Paste it into your agent's MCP settings, then replace the X4FORGE_KEY placeholder with a real agent key (X4 Forge: Create Agent Key).",
      "Create Agent Key",
    ).then((pick) => pick === "Create Agent Key" && vscode.commands.executeCommand("x4forge.createAgentKey"));
  } catch (err) {
    outcome = 'error';
    showBackendError(`Copy MCP config failed: ${redactMcpSecrets(err instanceof Error ? err.message : String(err))}`);
  } finally {
    finish(outcome);
  }
}

async function manageMcpRegistration(context: vscode.ExtensionContext): Promise<void> {
  const finish = beginNativeOperation('native.command');
  let outcome: ForgePerformanceOutcome = 'ok';
  try {
    if (!mcpRegistration) throw new Error("MCP registration controller is not initialized.");
    const status = mcpRegistration.getStatus();
    type ActionKind = 'enable-write' | 'enable-read' | 'disable' | 'retry-revoke' | 'manual-fallback';
    interface PickItem extends vscode.QuickPickItem {
      action: ActionKind;
      scope?: McpAllowedScope;
    }
    const items: PickItem[] = [];
    if (status.hostSupported) {
      if (status.state === 'revocation-pending') {
        items.push({
          label: "Retry Pending Key Revocation",
          description: `key ${status.keyId || "(pending)"}`,
          detail: "Confirm revocation of the previous owned key before enabling a new registration.",
          action: 'retry-revoke',
        });
      } else {
        items.push(
          {
            label: status.state === 'enabled' && status.scope === 'write'
              ? "Re-enable / Rotate Native MCP (write scope)"
              : "Enable Native MCP (write scope — recommended)",
            description: "guarded authoring / compile / validate — no deploy or spend",
            detail: "Stores key in context.secrets only; resolves sidecar and workspace-bound key lazily.",
            action: 'enable-write',
            scope: 'write',
          },
          {
            label: status.state === 'enabled' && status.scope === 'read'
              ? "Re-enable / Rotate Native MCP (read scope)"
              : "Enable Native MCP (read scope)",
            description: "inspection and deterministic analysis only",
            detail: "Stores key in context.secrets only; resolves sidecar and workspace-bound key lazily.",
            action: 'enable-read',
            scope: 'read',
          },
        );
      }
      if (status.state === 'enabled' || status.state === 'revocation-pending') {
        items.push({
          label: "Disable Native MCP & Revoke Owned Key",
          description: status.keyId ? `revokes ${status.keyId}` : "clears opt-in state",
          detail: "Stops advertising the MCP server and revokes the exact owned key on the Forge sidecar.",
          action: 'disable',
        });
      }
    } else if (status.state === 'revocation-pending') {
      items.push({
        label: "Retry Pending Key Revocation",
        description: `key ${status.keyId || "(pending)"}`,
        detail: "Host lacks native MCP provider API, but an owned key still awaits revocation confirmation.",
        action: 'retry-revoke',
      });
    }
    items.push({
      label: "Copy Manual MCP Config (Placeholder Fallback)",
      description: status.hostSupported ? "optional manual setup" : "unsupported host fallback",
      detail: "Copies non-secret JSON snippet to clipboard without touching external MCP config files.",
      action: 'manual-fallback',
    });

    const stateDetail = !status.hostSupported
      ? `unsupported host API (state: ${status.state})`
      : `${status.state}${status.state === 'enabled' ? ` · ${status.scope} · ${status.boundWorkspaceId || 'lazy workspace'}` : status.keyId ? ` · ${status.keyId}` : ''}`;
    const choice = await vscode.window.showQuickPick(items, {
      title: `X4 Forge Native MCP Registration — ${stateDetail}`,
      placeHolder: "Choose an opt-in Native MCP action",
    });
    if (!choice) {
      outcome = 'cancelled';
      return;
    }
    if (choice.action === 'manual-fallback') {
      await copyMcpConfig(context);
      return;
    }
    if (choice.action === 'retry-revoke') {
      const res = await mcpRegistration.retryPendingRevocation();
      if (res.ok) void vscode.window.showInformationMessage(`X4 Forge: ${redactMcpSecrets(res.message)}`);
      else void vscode.window.showWarningMessage(`X4 Forge: ${redactMcpSecrets(res.message)}`);
      return;
    }
    if (choice.action === 'disable') {
      const res = await mcpRegistration.disable();
      if (res.ok) void vscode.window.showInformationMessage(`X4 Forge: ${redactMcpSecrets(res.message)}`);
      else void vscode.window.showWarningMessage(`X4 Forge: ${redactMcpSecrets(res.message)}`);
      return;
    }
    const ttlChoice = await vscode.window.showQuickPick<vscode.QuickPickItem & { ttl: McpAllowedTtl }>(
      [
        { label: "7d", description: "expires in 7 days (recommended)", ttl: "7d" },
        { label: "24h", description: "expires in 24 hours", ttl: "24h" },
        { label: "30d", description: "expires in 30 days", ttl: "30d" },
        { label: "1h", description: "expires in 1 hour", ttl: "1h" },
      ],
      { title: "Select Native MCP Key Lifetime", placeHolder: "Workspace-bound key lifetime" },
    );
    if (!ttlChoice) {
      outcome = 'cancelled';
      return;
    }
    const res = await mcpRegistration.enable({ scope: choice.scope || 'write', ttl: ttlChoice.ttl });
    if (res.ok) {
      void vscode.window.showInformationMessage(`X4 Forge: ${redactMcpSecrets(res.message)}`);
    } else if (res.code === 'UNSUPPORTED_HOST_API') {
      void vscode.window.showWarningMessage(
        `X4 Forge: ${redactMcpSecrets(res.message)}`,
        "Copy Manual MCP Config",
      ).then(pick => {
        if (pick === "Copy Manual MCP Config") void copyMcpConfig(context);
      });
    } else {
      void vscode.window.showWarningMessage(`X4 Forge: ${redactMcpSecrets(res.message)}`);
    }
  } catch (err) {
    outcome = 'error';
    showBackendError(`Manage Native MCP failed: ${redactMcpSecrets(err instanceof Error ? err.message : String(err))}`);
  } finally {
    finish(outcome);
  }
}

// ---------------------------------------------------------------------------
// B57s1 — the self-describing mod folder: AGENTS.md + X4_NOTES.md generated from live
// server truth. GENERATED files (marked as such) — regenerated idempotently, hand edits
// are deliberately not preserved (staleness class).
// ---------------------------------------------------------------------------

async function writeAgentBrief(context: vscode.ExtensionContext, modPath: string, fromPath: string): Promise<boolean> {
  const handle = await ensureBackend(context);
  if (!handle.owned || !handle.token) return false;
  const res = await fetch(`${handle.baseUrl}/api/agent/project/brief?fromPath=${encodeURIComponent(fromPath)}`, {
    headers: backendApiHeaders(handle),
  });
  const data = (await res.json()) as { agentsMd?: string; notesMd?: string; error?: string };
  if (!res.ok || !data.agentsMd || !data.notesMd) throw new Error(data.error || `HTTP ${res.status}`);
  replaceFileSetAtomically([
    { file: path.join(modPath, "AGENTS.md"), data: data.agentsMd },
    { file: path.join(modPath, "X4_NOTES.md"), data: data.notesMd },
  ]);
  log(`agent brief written for "${fromPath}" (AGENTS.md + X4_NOTES.md)`);
  return true;
}

async function refreshAgentBrief(context: vscode.ExtensionContext): Promise<void> {
  const finish = beginNativeOperation('native.command');
  let outcome: ForgePerformanceOutcome = 'ok';
  try {
    const handle = await ensureBackend(context);
    if (!handle.owned || !handle.token) {
      void vscode.window.showInformationMessage("X4 Forge: attached to an externally-run Forge — no credential to read its project data.");
      return;
    }
    // Prefer a mod folder already in the workspace; else prompt.
    const modFolders = (vscode.workspace.workspaceFolders || []).filter((f) => f.name.startsWith("X4 Mod: "));
    let modPath: string | null = null;
    let fromPath: string | null = null;
    if (modFolders.length === 1) {
      modPath = modFolders[0].uri.fsPath;
      fromPath = path.basename(modPath);
    } else if (modFolders.length > 1) {
      const pick = await vscode.window.showQuickPick(modFolders.map((f) => f.name.replace("X4 Mod: ", "")), { placeHolder: "Which mod?" });
      if (!pick) { outcome = 'cancelled'; return; }
      modPath = modFolders.find((f) => f.name === `X4 Mod: ${pick}`)?.uri.fsPath ?? null;
      fromPath = pick;
    } else {
      fromPath = (await vscode.window.showInputBox({ prompt: "Mod folder name under the Mod Workspace root" }))?.trim() || null;
      if (!fromPath) { outcome = 'cancelled'; return; }
      const cfgRes = await fetch(`${handle.baseUrl}/api/schema/config`, { headers: { Authorization: `Bearer ${handle.token}` } });
      const cfgData = (await cfgRes.json()) as { resolved?: { modWorkspacePath?: string } };
      const root = (cfgData.resolved?.modWorkspacePath || "").trim();
      if (!root) throw new Error("No Mod Workspace root configured.");
      modPath = path.join(root, fromPath);
    }
    if (!modPath || !fs.existsSync(modPath)) throw new Error(`Mod folder not found: ${modPath}`);
    await writeAgentBrief(context, modPath, fromPath!);
    void vscode.window.setStatusBarMessage(`X4 Forge: agent brief refreshed for "${fromPath}".`, 6000);
  } catch (err) {
    outcome = 'error';
    showBackendError(`Refresh Agent Brief failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    finish(outcome);
  }
}

// ---------------------------------------------------------------------------
// B57s3 — cue navigation (aid, not verdict) + unsaved-buffer diagnostics.
// ---------------------------------------------------------------------------

async function diskMdNavigationFiles(directory: string): Promise<string[]> {
  const entries = await fs.promises.readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return entries.filter(entry => entry.isFile() && path.extname(entry.name).toLowerCase() === ".xml")
    .map(entry => entry.name);
}

function openXmlDirectoryDocuments(directory: string) {
  const documents = new Map<string, { document: vscode.TextDocument; version: number }>();
  for (const document of vscode.workspace.textDocuments) {
    if (document.uri.scheme !== "file" || document.isClosed) continue;
    const file = document.uri.fsPath;
    const relative = path.relative(directory, file);
    if (path.isAbsolute(relative) || path.dirname(relative) !== "." || path.extname(relative).toLowerCase() !== ".xml") continue;
    documents.set(process.platform === "win32" ? relative.toLowerCase() : relative, { document, version: document.version });
  }
  return documents;
}

async function mdNavigationSiblings(
  directory: string, caller: vscode.TextDocument, token: vscode.CancellationToken, scriptName?: string,
  includeSignatures = false,
): Promise<MdDefinitionDocument[] | undefined> {
  const open = openXmlDirectoryDocuments(directory);
  const keyOf = (name: string) => process.platform === "win32" ? name.toLowerCase() : name;
  const callerKey = keyOf(path.basename(caller.uri.fsPath));
  const scriptKey = scriptName?.toLowerCase();
  const collectReferences = scriptKey === undefined;
  const matches: MdDefinitionDocument[] = [];
  try {
    const diskNames = await diskMdNavigationFiles(directory);
    const files = new Map(diskNames.map(name => [keyOf(name), path.join(directory, name)]));
    for (const [key, value] of open) files.set(key, value.document.uri.fsPath);
    files.delete(callerKey);
    if (files.size > LIVE_FILE_LIMIT) return undefined;

    let remaining = 4 * MAX_MD_DEFINITION_SOURCE;
    const closedReads: Array<{ file: string; text: string }> = [];
    const skippedCallHeaders = new Map<string, string>();
    const stampOf = (stat: fs.BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
    for (const [key, file] of files) {
      if (token.isCancellationRequested) return undefined;
      const buffer = open.get(key);
      const disk = buffer ? undefined : await fs.promises.stat(file, { bigint: true });
      const size = Number(disk?.size ?? 0n);
      if (size > MAX_MD_DEFINITION_SOURCE || size > remaining) return undefined;
      const text = buffer ? buffer.document.getText() : await fs.promises.readFile(file, "utf8");
      remaining -= Buffer.byteLength(text);
      if (text.length > MAX_MD_DEFINITION_SOURCE || remaining < 0) return undefined;
      if (includeSignatures && mdCallScriptHeader(text)?.toLowerCase() !== scriptKey) {
        if (disk) skippedCallHeaders.set(file, stampOf(disk));
        continue;
      }
      const script = readMdDefinitionDocument(file, text, undefined, collectReferences, { includeSignatures });
      if (includeSignatures && !script) return undefined;
      const matchesScript = !!script && (collectReferences || script.name.toLowerCase() === scriptKey);
      if (matchesScript) matches.push(script);
      if (!collectReferences && matches.length > 1) return undefined;
      if (!buffer && (collectReferences || matchesScript)) closedReads.push({ file, text });
    }
    // Recheck closed buffers before returning positions computed from their earlier bytes.
    for (const { file, text } of closedReads) {
      if (token.isCancellationRequested || (await fs.promises.stat(file)).size > MAX_MD_DEFINITION_SOURCE
        || await fs.promises.readFile(file, "utf8") !== text) return undefined;
    }
    // A previously unrelated file can change into a duplicate provider during an awaited read.
    for (const [file, stamp] of skippedCallHeaders) {
      if (token.isCancellationRequested || stampOf(await fs.promises.stat(file, { bigint: true })) !== stamp) return undefined;
    }
    const currentDiskNames = await diskMdNavigationFiles(directory);
    const before = new Set(diskNames.map(keyOf));
    if (currentDiskNames.length !== before.size || currentDiskNames.some(name => !before.has(keyOf(name)))) return undefined;
  } catch {
    return undefined;
  }
  const current = openXmlDirectoryDocuments(directory);
  if (current.size !== open.size || [...open].some(([key, before]) => {
    const after = current.get(key);
    return after?.document !== before.document || after.version !== before.version;
  })) return undefined;
  return matches;
}

function editorCallKind(root: string, doc: vscode.TextDocument): "md" | "aiscripts" | undefined {
  const relative = path.relative(root, path.dirname(doc.uri.fsPath));
  const directory = process.platform === "win32" ? relative.toLowerCase() : relative;
  return directory === "md" || directory === "aiscripts" ? directory : undefined;
}

async function editorMdCallHelp(
  root: string, doc: vscode.TextDocument, pos: vscode.Position, token: vscode.CancellationToken, mode: MdCallHelpMode = "signature",
) {
  if (token.isCancellationRequested) return undefined;
  const version = doc.version;
  const request = readMdCallHelpRequest(doc.uri.fsPath, doc.getText(), doc.offsetAt(pos), mode);
  if (!request) return undefined;
  const siblings = await mdNavigationSiblings(path.join(root, "md"), doc, token, request.script, true);
  if (!siblings || token.isCancellationRequested || doc.isClosed || doc.version !== version) return undefined;
  return resolveMdCallHelp(request, siblings);
}

function callParameterDetail(parameter: { hasDefault: boolean; defaultValue?: string }): string {
  return parameter.hasDefault ? 'Default: ' + (parameter.defaultValue || '""') : "Required";
}

function editorCallSignatureHelp(
  root: string, help: NonNullable<Awaited<ReturnType<typeof editorMdCallHelp>>> | AiScriptCallHelp,
): vscode.SignatureHelp {
  let label = help.name + "(";
  const parameters = help.parameters.map((parameter, index) => {
    if (index) label += ", ";
    const start = label.length;
    label += parameter.name;
    const end = label.length;
    if (parameter.hasDefault) label += ' = ' + (parameter.defaultValue || '""');
    const detail = callParameterDetail(parameter);
    return new vscode.ParameterInformation([start, end], parameter.comment ? parameter.comment + "\n\n" + detail : detail);
  });
  const location = path.relative(root, help.location.file);
  const line = "start" in help.location ? help.location.start.line : help.location.line;
  const signature = new vscode.SignatureInformation(label + ")", location + ":" + (line + 1));
  signature.parameters = parameters;
  const result = new vscode.SignatureHelp();
  result.signatures = [signature];
  result.activeSignature = 0;
  result.activeParameter = help.activeParameter;
  return result;
}

function registerNavProviders(context: vscode.ExtensionContext): void {
  const selector: vscode.DocumentSelector = [{ scheme: "file", pattern: "**/md/*.xml" }];
  const aiSelector: vscode.DocumentSelector = [{ scheme: "file", pattern: "**/aiscripts/*.xml" }];
  const aiLocation = ({ file, start, end }: AiScriptLocation) => new vscode.Location(vscode.Uri.file(file),
    new vscode.Range(new vscode.Position(start.line, start.column), new vscode.Position(end.line, end.column)));

  context.subscriptions.push(
    vscode.languages.registerDefinitionProvider(aiSelector, {
      async provideDefinition(doc, pos, token) {
        if (token.isCancellationRequested) return undefined;
        const finish = beginNativeOperation("native.provider.read");
        let outcome: ForgePerformanceOutcome = "ok";
        try {
          const root = modRootFor(doc.uri.fsPath);
          if (!root) return undefined;
          const version = doc.version;
          const offset = doc.offsetAt(pos);
          const help = await provideAuthoredAiScriptCallHelp(root, doc, offset, token, LIVE_FILE_LIMIT, "definition");
          if (doc.isClosed || doc.version !== version || token.isCancellationRequested) return undefined;
          const result = help?.parameterLocation
            ?? await provideAuthoredAiScriptDefinition(root, doc, offset, token, LIVE_FILE_LIMIT);
          return result ? aiLocation(result) : undefined;
        } catch (error) {
          outcome = "error";
          throw error;
        } finally {
          finish(outcome);
        }
      },
    }),
    vscode.languages.registerReferenceProvider(aiSelector, {
      async provideReferences(doc, pos, referenceContext, token) {
        if (token.isCancellationRequested) return undefined;
        const finish = beginNativeOperation("native.provider.read");
        let outcome: ForgePerformanceOutcome = "ok";
        try {
          const root = modRootFor(doc.uri.fsPath);
          if (!root) return undefined;
          const result = await provideAuthoredAiScriptReferences(
            root, doc, doc.offsetAt(pos), token, LIVE_FILE_LIMIT, referenceContext.includeDeclaration);
          return result?.map(aiLocation);
        } catch (error) {
          outcome = "error";
          throw error;
        } finally {
          finish(outcome);
        }
      },
    }),
    vscode.languages.registerSignatureHelpProvider([...selector, ...aiSelector], {
      async provideSignatureHelp(doc, pos, token) {
        if (token.isCancellationRequested) return undefined;
        const containingDirectory = path.basename(path.dirname(doc.uri.fsPath));
        const aiDocument = (process.platform === "win32" ? containingDirectory.toLowerCase() : containingDirectory) === "aiscripts";
        if (aiDocument && !isAiScriptCallCandidate(doc.getText(), doc.offsetAt(pos), "signature")) return undefined;
        const finish = beginNativeOperation("native.provider.read");
        let outcome: ForgePerformanceOutcome = "ok";
        try {
          const root = modRootFor(doc.uri.fsPath);
          const callKind = root && editorCallKind(root, doc);
          if (!root || !callKind) return undefined;
          const help = callKind === "aiscripts"
            ? await provideAuthoredAiScriptCallHelp(root, doc, doc.offsetAt(pos), token, LIVE_FILE_LIMIT, "signature")
            : await editorMdCallHelp(root, doc, pos, token);
          return help ? editorCallSignatureHelp(root, help) : undefined;
        } catch (error) {
          outcome = "error";
          throw error;
        } finally {
          finish(outcome);
        }
      },
    }, '"', "'", " "),
    vscode.languages.registerDefinitionProvider(selector, {
      async provideDefinition(doc, pos, token) {
        const finish = beginNativeOperation('native.provider.read');
        let outcome: ForgePerformanceOutcome = 'ok';
        try {
          const root = modRootFor(doc.uri.fsPath);
          if (!root || token.isCancellationRequested) return undefined;
          const version = doc.version;
          const inMod = editorCallKind(root, doc) === "md";
          const origin = readMdDefinitionDocument(doc.uri.fsPath, doc.getText(), doc.offsetAt(pos), false, { expressionDefinition: inMod });
          if (!origin) return undefined;
          const expression = origin.reference ? undefined : origin.expressionReference;
          let isCurrent = () => !doc.isClosed && doc.version === version && !token.isCancellationRequested;
          let location: ReturnType<typeof resolveMdDefinition>;
          if (!origin.reference && inMod) {
            location = (await editorMdCallHelp(root, doc, pos, token, "definition"))?.parameterLocation;
          }
          const target = origin.reference ?? expression?.target;
          if (!location && target && isCurrent()) {
            if (expression && !isScriptExpressionRole(expression.tag, expression.attribute)) {
              const authority = backend;
              if (!authority) return undefined;
              const { baseUrl, workspaceId, clientId, token: credential } = authority;
              const documentIsCurrent = isCurrent;
              isCurrent = () => documentIsCurrent() && backend === authority
                && authority.baseUrl === baseUrl && authority.workspaceId === workspaceId
                && authority.clientId === clientId && authority.token === credential;
              const facts = await langGet<{ domain: string; tag: string; attrs: Array<ScriptAttributeType & { name: string }> }>(
                "attrs", { file: relModPath(root, doc.uri.fsPath), root: "mdscript", tag: expression.tag }, { fresh: true });
              const spec = facts?.domain === "md" && facts.tag === expression.tag && Array.isArray(facts.attrs)
                ? facts.attrs.find(attr => attr?.name === expression.attribute)
                : undefined;
              if (!isCurrent() || !isScriptExpressionRole(expression.tag, expression.attribute, spec)) return undefined;
            }
            const siblings = target.script
              ? await mdNavigationSiblings(path.join(root, "md"), doc, token, target.script)
              : [];
            if (!siblings || !isCurrent()) return undefined;
            location = resolveMdDefinition(origin, siblings, { allowExpression: !!expression });
          }
          if (!location || !isCurrent()) return undefined;
          return new vscode.Location(vscode.Uri.file(location.file), new vscode.Position(location.line, location.column));
        } catch (error) {
          outcome = 'error';
          throw error;
        } finally {
          finish(outcome);
        }
      },
    }),
    vscode.languages.registerReferenceProvider(selector, {
      async provideReferences(doc, pos, context, token) {
        const finish = beginNativeOperation('native.provider.read');
        let outcome: ForgePerformanceOutcome = 'ok';
        try {
          const root = modRootFor(doc.uri.fsPath);
          if (!root || token.isCancellationRequested) return undefined;
          const version = doc.version;
          const origin = readMdDefinitionDocument(doc.uri.fsPath, doc.getText(), doc.offsetAt(pos), true);
          if (!origin || (!origin.reference && !origin.declaration)) return undefined;
          const siblings = await mdNavigationSiblings(path.join(root, "md"), doc, token);
          if (!siblings || doc.isClosed || doc.version !== version || token.isCancellationRequested) return undefined;
          return resolveMdReferences(origin, siblings, context.includeDeclaration)
            .map(loc => new vscode.Location(vscode.Uri.file(loc.file), new vscode.Position(loc.line, loc.column)));
        } catch (error) {
          outcome = 'error';
          throw error;
        } finally {
          finish(outcome);
        }
      },
    }),
  );

  // Unsaved-buffer diagnostics: all open buffers overlay a complete disk scan and go
  // through the full inline validator. Open/change/save all schedule the same referee.
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      scheduleLiveValidation(context, e.document, 650);
    }),
    vscode.workspace.onDidOpenTextDocument((doc) => scheduleLiveValidation(context, doc, 80)),
    vscode.workspace.onDidSaveTextDocument((doc) => scheduleLiveValidation(context, doc, 80)),
  );
  for (const doc of vscode.workspace.textDocuments) scheduleLiveValidation(context, doc, 120);
  for (const folder of vscode.workspace.workspaceFolders || []) {
    const roots: string[] = [];
    if (fs.existsSync(path.join(folder.uri.fsPath, "content.xml"))) roots.push(folder.uri.fsPath);
    else {
      try {
        for (const entry of fs.readdirSync(folder.uri.fsPath, { withFileTypes: true })) {
          if (entry.isDirectory() && !entry.name.startsWith(".") && fs.existsSync(path.join(folder.uri.fsPath, entry.name, "content.xml"))) {
            roots.push(path.join(folder.uri.fsPath, entry.name));
          }
        }
      } catch { /* workspace folder may disappear during activation */ }
    }
    roots.forEach((root, index) => scheduleLiveRootValidation(context, root, 180 + index * 40));
  }
}

const LIVE_FILE_LIMIT = 2000;
const liveTimers = new Map<string, ReturnType<typeof setTimeout>>();
// One observer per existing debounce timer; no additional work or timer is scheduled.
const liveQueueFinishes = new Map<string, NativeFinish>();
const liveGenerations = new Map<string, number>();
const diagnosticUrisByRoot = new Map<string, Set<string>>();
const trackedModRoots = new Set<string>();

function setRootValidationWarning(root: string, code: string, message: string): void {
  const finish = beginNativeOperation('native.validation.apply');
  let outcome: ForgePerformanceOutcome = 'ok';
  try {
    const key = path.resolve(root).toLowerCase();
    const uri = vscode.Uri.file(path.join(root, "content.xml"));
    for (const stale of diagnosticUrisByRoot.get(key) || []) diagCollection?.delete(vscode.Uri.parse(stale));
    const warning = new vscode.Diagnostic(new vscode.Range(0, 0, 0, 0), message, vscode.DiagnosticSeverity.Warning);
    warning.source = "x4forge";
    warning.code = code;
    diagCollection?.set(uri, [warning]);
    diagnosticUrisByRoot.set(key, new Set([uri.toString()]));
  } catch (error) {
    outcome = 'error';
    throw error;
  } finally {
    finish(outcome);
  }
}

function isAuthoringDocument(doc: vscode.TextDocument): boolean {
  return (doc.uri.scheme === "file" && /\.(xml|lua)$/i.test(doc.uri.fsPath))
    || (doc.uri.scheme === 'x4forge-node' && doc.languageId === 'xml');
}

function scheduleLiveValidation(context: vscode.ExtensionContext, doc: vscode.TextDocument, delayMs: number): void {
  if (!isAuthoringDocument(doc)) return;
  if (doc.uri.scheme === 'x4forge-node') {
    scheduleNodeDocumentValidation(doc, delayMs);
    return;
  }
  const root = modRootFor(doc.uri.fsPath);
  if (!root) return;
  scheduleLiveRootValidation(context, root, delayMs);
}

function scheduleNodeDocumentValidation(doc: vscode.TextDocument, delayMs: number): void {
  const key = `node:${doc.uri.toString()}`;
  const prior = liveTimers.get(key);
  if (prior) clearTimeout(prior);
  liveQueueFinishes.get(key)?.('superseded');
  const generation = (liveGenerations.get(key) || 0) + 1;
  liveGenerations.set(key, generation);
  const finishQueue = beginNativeOperation('native.validation.queue');
  liveQueueFinishes.set(key, finishQueue);
  try {
    liveTimers.set(key, setTimeout(() => {
      liveTimers.delete(key);
      if (liveQueueFinishes.get(key) === finishQueue) liveQueueFinishes.delete(key);
      finishQueue(liveGenerations.get(key) === generation ? 'ok' : 'superseded');
      void validateNodeDocument(doc, key, generation);
    }, delayMs));
  } catch (error) {
    liveQueueFinishes.delete(key);
    finishQueue('error');
    throw error;
  }
}

async function validateNodeDocument(doc: vscode.TextDocument, key: string, generation: number): Promise<void> {
  let finishPhase: NativeFinish = () => undefined;
  try {
    if (!backend?.owned || !backend.token) return;
    const pathName = 'md/x4forge-node-selection.xml';
    finishPhase = beginNativeOperation('native.validation.overlay');
    const content = doc.getText();
    finishPhase();
    const response = await fetch(`${backend.baseUrl}/api/agent/project/validate/check`, {
      method: 'POST',
      headers: freshActionOperationHeaders({ Authorization: `Bearer ${backend.token}`, 'Content-Type': 'application/json' }),
      body: (() => {
        finishPhase = beginNativeOperation('native.validation.serialize');
        const body = JSON.stringify({ project: { id: 'x4forge_node_selection', name: 'X4 Forge node selection', files: [
          { path: 'content.xml', content: '<content id="x4forge_node_selection" name="X4 Forge node selection" version="1" />' },
          { path: pathName, content },
        ] } });
        finishPhase();
        finishPhase = beginNativeOperation('native.validation.http');
        return body;
      })(),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json() as { flat?: FlatFinding[] };
    if (liveGenerations.get(key) !== generation) { finishPhase('superseded'); return; }
    finishPhase();
    finishPhase = beginNativeOperation('native.validation.map');
    const relevant = (data.flat || []).filter(finding => {
      const code = String(finding.code || '').toLowerCase();
      const message = String(finding.message || '').toLowerCase();
      if (/manifest|package|doctor|readiness/.test(code) || /no mission cue|no executable entry point/.test(message)) return false;
      return !finding.filePath || finding.filePath.replace(/\\/g, '/').toLowerCase() === pathName;
    });
    const includeInfo = vscode.workspace.getConfiguration("x4forge", doc.uri).get<boolean>("problemsIncludeInfoDiagnostics") === true;
    const mapped = mapFlatFindings(filterProblemsFindings(relevant, includeInfo), [pathName]);
    const list = mapped.byFile.get(pathName) || [];
    finishPhase();
    finishPhase = beginNativeOperation('native.validation.apply');
    const snapshot = list.some(item => item.column !== undefined) ? content : undefined;
    const rangeFor = createDiagnosticRangeMapper(snapshot, doc);
    diagCollection?.set(doc.uri, list.map(item => {
      const { line, start, end } = rangeFor(item);
      const diagnostic = new vscode.Diagnostic(new vscode.Range(line, start, line, end), item.message, DIAG_SEVERITY[item.severity]);
      diagnostic.source = 'x4forge';
      if (item.code) diagnostic.code = item.code;
      return diagnostic;
    }));
    finishPhase();
  } catch (error) {
    if (liveGenerations.get(key) !== generation) { finishPhase('superseded'); return; }
    finishPhase('error');
    const finishApply = beginNativeOperation('native.validation.apply');
    let applyOutcome: ForgePerformanceOutcome = 'ok';
    try {
      const diagnostic = new vscode.Diagnostic(new vscode.Range(0, 0, 0, 0), `X4 Forge could not validate this node document: ${error instanceof Error ? error.message : String(error)}`, vscode.DiagnosticSeverity.Warning);
      diagnostic.source = 'x4forge';
      diagCollection?.set(doc.uri, [diagnostic]);
    } catch (applyError) {
      applyOutcome = 'error';
      throw applyError;
    } finally {
      finishApply(applyOutcome);
    }
  }
}

function scheduleLiveRootValidation(context: vscode.ExtensionContext, root: string, delayMs = 650): void {
  const resolvedRoot = path.resolve(root);
  trackedModRoots.add(resolvedRoot);
  const key = resolvedRoot.toLowerCase();
  const prior = liveTimers.get(key);
  if (prior) clearTimeout(prior);
  liveQueueFinishes.get(key)?.('superseded');
  const generation = (liveGenerations.get(key) || 0) + 1;
  liveGenerations.set(key, generation);
  const finishQueue = beginNativeOperation('native.validation.queue');
  liveQueueFinishes.set(key, finishQueue);
  try {
    liveTimers.set(key, setTimeout(() => {
      liveTimers.delete(key);
      if (liveQueueFinishes.get(key) === finishQueue) liveQueueFinishes.delete(key);
      finishQueue(liveGenerations.get(key) === generation ? 'ok' : 'superseded');
      void ensureBackend(context)
        .then(() => liveValidateRoot(root, generation))
        .catch((err) => log(`continuous validation unavailable: ${err instanceof Error ? err.message : String(err)}`));
    }, delayMs));
  } catch (error) {
    liveQueueFinishes.delete(key);
    finishQueue('error');
    throw error;
  }
}

function nativePropertyCorrectionAccess(handle: BackendHandle, root: string): PropertyCorrectionAccess | undefined {
  const { token, clientId, workspaceId, baseUrl, workspaceSelection } = handle;
  if (!handle.owned || !token || !clientId || !workspaceId) return undefined;
  const isCurrent = () => backend === handle && handle.token === token && handle.clientId === clientId
    && handle.workspaceId === workspaceId && handle.baseUrl === baseUrl && handle.workspaceSelection === workspaceSelection;
  return {
    workspaceId,
    isCurrent,
    async validate(project) {
      if (!isCurrent()) throw new Error("Select the current Forge workspace before applying this Quick Fix.");
      const headers = freshActionOperationHeaders(backendApiHeaders(handle, true));
      headers.set("X-Forge-Verify-Property-Correction", "1");
      headers.set("X-Forge-Editor-Source", encodeURIComponent(root));
      const response = await fetchWithTimeout(`${baseUrl}/api/agent/project/validate/check`, 20_000, {
        method: "POST", redirect: "error", headers, body: JSON.stringify({ project }),
      });
      if (response?.status === 409) throw new Error("The selected Forge workspace no longer owns this mod source.");
      if (!response?.ok) throw new Error("Forge could not validate the current Quick Fix inputs.");
      return await response.json() as PropertyCorrectionValidation;
    },
  };
}

async function liveValidateRoot(root: string, generation: number): Promise<void> {
  let finishPhase: NativeFinish = () => undefined;
  try {
    const handle = backend;
    if (!handle?.owned || !handle.token) {
      setRootValidationWarning(root, "validation.backend_credential_unavailable", "X4 Forge continuous validation is unavailable because this extension attached to an externally managed backend without a credential. The Studio still validates continuously; native IDE squiggles require the extension-managed sidecar.");
      return;
    }
    finishPhase = beginNativeOperation('native.validation.scan');
    const byPath = new Map<string, { path: string; content: string }>();
    let overflow = false;
    const walk = (rel: string) => {
      if (byPath.size >= LIVE_FILE_LIMIT) { overflow = true; return; }
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(path.join(root, ...rel.split("/").filter(Boolean)), { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (byPath.size >= LIVE_FILE_LIMIT) { overflow = true; return; }
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!e.name.startsWith(".") && e.name.toLowerCase() !== "node_modules") walk(childRel);
          continue;
        }
        if (!/\.(xml|lua)$/i.test(e.name)) continue;
        try { byPath.set(childRel.toLowerCase(), { path: childRel, content: fs.readFileSync(path.join(root, ...childRel.split("/")), "utf8") }); } catch { /* skip */ }
      }
    };
    walk("");
    finishPhase();
    finishPhase = beginNativeOperation('native.validation.overlay');
    for (const open of vscode.workspace.textDocuments) {
      if (!isAuthoringDocument(open)) continue;
      const rel = path.relative(root, open.uri.fsPath);
      if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
      const normalized = rel.replace(/\\/g, "/");
      byPath.set(normalized.toLowerCase(), { path: normalized, content: open.getText() });
    }
    finishPhase();
    if (overflow || byPath.size > LIVE_FILE_LIMIT) {
      setRootValidationWarning(root, "validation.file_limit", `X4 Forge continuous validation stopped: this mod exceeds the ${LIVE_FILE_LIMIT.toLocaleString()}-file safety limit. No partial clean result was reported.`);
      return;
    }
    const files = [...byPath.values()];
    const correctionAccess = nativePropertyCorrectionAccess(handle, root);
    const headers = freshActionOperationHeaders(correctionAccess
      ? backendApiHeaders(handle, true)
      : { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" });
    if (correctionAccess) {
      headers.set("X-Forge-Verify-Property-Correction", "offer");
      headers.set("X-Forge-Editor-Source", encodeURIComponent(root));
    }
    const res = await fetch(`${handle.baseUrl}/api/agent/project/validate/check`, {
      method: "POST",
      headers,
      body: (() => {
        finishPhase = beginNativeOperation('native.validation.serialize');
        const body = JSON.stringify({ project: { id: path.basename(root), name: path.basename(root), files } });
        finishPhase();
        finishPhase = beginNativeOperation('native.validation.http');
        return body;
      })(),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as PropertyCorrectionValidation & { flat?: FlatFinding[] };
    const key = path.resolve(root).toLowerCase();
    if (liveGenerations.get(key) !== generation) { finishPhase('superseded'); return; }
    finishPhase();
    finishPhase = beginNativeOperation('native.validation.map');
    const includeInfo = vscode.workspace.getConfiguration("x4forge", vscode.Uri.file(root)).get<boolean>("problemsIncludeInfoDiagnostics") === true;
    const mapped = mapFlatFindings(filterProblemsFindings(data.flat || [], includeInfo), files.map((f) => f.path));
    finishPhase();
    finishPhase = beginNativeOperation('native.validation.apply');
    const currentUris = new Set<string>();
    for (const [rel, list] of mapped.byFile) {
      const uri = vscode.Uri.file(path.join(root, ...rel.split("/")));
      currentUris.add(uri.toString());
      const open = vscode.workspace.textDocuments.find((candidate) => candidate.uri.toString() === uri.toString());
      const snapshot = list.some(item => item.column !== undefined) ? byPath.get(rel.toLowerCase())?.content : undefined;
      const rangeFor = createDiagnosticRangeMapper(snapshot, open);
      const correctionRanges = open && snapshot !== undefined
        ? propertyCorrection?.remember(root, open, rel, snapshot, data, correctionAccess,
          () => liveGenerations.get(key) === generation)
        : undefined;
      diagCollection?.set(uri, list.map((d) => {
        const { line, start, end } = rangeFor(d);
        const exact = d.code === "scriptproperty.unknown" && d.column !== undefined
          ? correctionRanges?.get(`${d.line}:${d.column}`) : undefined;
        const diag = new vscode.Diagnostic(exact ?? new vscode.Range(line, start, line, end), d.message, DIAG_SEVERITY[d.severity] ?? vscode.DiagnosticSeverity.Information);
        diag.source = "x4forge";
        if (d.code) diag.code = d.code;
        return diag;
      }));
    }
    for (const stale of diagnosticUrisByRoot.get(key) || []) {
      if (!currentUris.has(stale)) diagCollection?.delete(vscode.Uri.parse(stale));
    }
    diagnosticUrisByRoot.set(key, currentUris);
    finishPhase();
    log(`continuous validation: ${path.basename(root)} · ${mapped.total} finding(s) across ${files.length} file(s)`);
  } catch (error) {
    const key = path.resolve(root).toLowerCase();
    if (liveGenerations.get(key) !== generation) { finishPhase('superseded'); return; }
    finishPhase('error');
    setRootValidationWarning(root, "validation.request_failed", `X4 Forge continuous validation could not refresh: ${error instanceof Error ? error.message : String(error)}. The previous result was discarded so it cannot masquerade as current.`);
  }
}

// ---------------------------------------------------------------------------
// B57s4 — proof artifact: one page of machine evidence, written into the mod folder.
// ---------------------------------------------------------------------------

async function generateProof(context: vscode.ExtensionContext): Promise<void> {
  const finish = beginNativeOperation('native.command');
  let outcome: ForgePerformanceOutcome = 'ok';
  try {
    const handle = await ensureBackend(context);
    if (!handle.owned || !handle.token) {
      void vscode.window.showInformationMessage("X4 Forge: attached to an externally-run Forge — no credential for its evidence.");
      return;
    }
    const modFolders = (vscode.workspace.workspaceFolders || []).filter((f) => f.name.startsWith("X4 Mod: "));
    const fromPath = modFolders.length === 1
      ? path.basename(modFolders[0].uri.fsPath)
      : (await vscode.window.showInputBox({ prompt: "Mod folder name for the proof (blank = active workspace only)" }))?.trim() || "";
    const res = await fetch(`${handle.baseUrl}/api/agent/proof?fromPath=${encodeURIComponent(fromPath)}`, {
      headers: backendApiHeaders(handle),
    });
    const data = (await res.json()) as { markdown?: string; error?: string };
    if (!res.ok || !data.markdown) throw new Error(data.error || `HTTP ${res.status}`);
    const target = modFolders.length === 1 ? modFolders[0].uri.fsPath : null;
    if (target) {
      atomicWriteFile(path.join(target, "PROOF.md"), data.markdown);
      const doc = await vscode.workspace.openTextDocument(path.join(target, "PROOF.md"));
      await vscode.window.showTextDocument(doc, { preview: true });
      log(`PROOF.md written to ${target}`);
    } else {
      const doc = await vscode.workspace.openTextDocument({ content: data.markdown, language: "markdown" });
      await vscode.window.showTextDocument(doc, { preview: true });
    }
  } catch (err) {
    outcome = 'error';
    showBackendError(`Generate Proof failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    finish(outcome);
  }
}

// ---------------------------------------------------------------------------
// B57s5 — two-way adopt (default-on: x4forge.twoWayEditing). IDE file edits can be
// ADOPTED into the canvas via the server's guarded importer — never silently: every
// adoption is an explicit user action; refusals surface their reason; adopt/refuse
// counters retain adoption/refusal observability; guarded import and conflict checks
// remain authoritative even though the extension now enables this path by default.
// ---------------------------------------------------------------------------

let adoptWatcher: vscode.FileSystemWatcher | null = null;
let adoptPromptOpen = false;

function telemetryBump(context: vscode.ExtensionContext, key: "adoptCount" | "declineCount" | "guardRefusals" | "conflictCount"): void {
  const k = `x4forge.telemetry.${key}`;
  const next = (context.globalState.get<number>(k) || 0) + 1;
  void context.globalState.update(k, next);
  log(`telemetry ${key} = ${next}`);
}

function registerTwoWayEditing(context: vscode.ExtensionContext): void {
  const enabled = vscode.workspace.getConfiguration("x4forge").get<boolean>("twoWayEditing") === true;
  if (!enabled || adoptWatcher) return;
  adoptWatcher = vscode.workspace.createFileSystemWatcher("**/*.{xml,lua,json,md,txt}");
  context.subscriptions.push(
    adoptWatcher,
    adoptWatcher.onDidChange((uri) => void offerAdopt(context, uri)),
    adoptWatcher.onDidCreate((uri) => void offerAdopt(context, uri)),
  );
  log("two-way editing watcher active (x4forge.twoWayEditing=true)");
}

async function offerAdopt(context: vscode.ExtensionContext, uri: vscode.Uri): Promise<void> {
  const root = modRootFor(uri.fsPath);
  if (!root || adoptPromptOpen || !backend?.owned || !backend.token) return;
  adoptPromptOpen = true;
  try {
    const rel = relModPath(root, uri.fsPath);
    const pick = await vscode.window.showInformationMessage(
      `X4 Forge: "${rel}" changed on disk. Adopt the folder's current state into the canvas? (Guarded — a lossy import refuses instead of corrupting.)`,
      "Adopt into canvas", "Not now",
    );
    if (pick !== "Adopt into canvas") { telemetryBump(context, "declineCount"); return; }
    await adoptFolderIntoCanvas(context, path.basename(root));
  } finally {
    adoptPromptOpen = false;
  }
}

async function readJsonResponseSafe<T>(res: Response, label: string): Promise<T> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    const preview = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
    throw new Error(`${label} returned non-JSON response (HTTP ${res.status})${preview ? `: ${preview}` : ""}`);
  }
}

async function adoptFolderIntoCanvas(context: vscode.ExtensionContext, folderName: string): Promise<void> {
  try {
    if (!backend?.owned || !backend.token) throw new Error("no owned sidecar");
    const auth = backendApiHeaders(backend, true);
    const wsRes = await fetch(`${backend.baseUrl}/api/agent/workspace`, { headers: auth });
    const wsData = await readJsonResponseSafe<{ version?: number; error?: string }>(wsRes, "workspace read");
    if (!wsRes.ok) throw new Error(wsData.error || `workspace read refused (HTTP ${wsRes.status})`);
    const importRes = await fetch(`${backend.baseUrl}/api/agent/mod-folder/import`, {
      method: "POST", headers: freshActionOperationHeaders(auth), body: JSON.stringify({ path: folderName }),
    });
    const imported = await readJsonResponseSafe<{ success?: boolean; workspace?: unknown; report?: { skipped?: unknown[]; reason?: string }; error?: string }>(importRes, "mod-folder import");
    if (!importRes.ok || !imported.success || !imported.workspace) {
      telemetryBump(context, "guardRefusals");
      throw new Error(imported.error || imported.report?.reason || `guarded import refused (HTTP ${importRes.status})`);
    }
    const commitRes = await fetch(`${backend.baseUrl}/api/agent/workspace`, {
      method: "POST", headers: freshActionOperationHeaders(auth),
      body: JSON.stringify({ workspace: imported.workspace, expectedVersion: wsData.version }),
    });
    const committed = await readJsonResponseSafe<{ applied?: boolean; error?: string }>(commitRes, "workspace commit");
    if (commitRes.status === 409) {
      telemetryBump(context, "conflictCount");
      throw new Error("canvas changed while adopting — nothing applied; re-run adopt when ready");
    }
    if (!commitRes.ok || !committed.applied) throw new Error(committed.error || `commit refused (HTTP ${commitRes.status})`);
    telemetryBump(context, "adoptCount");
    const skipped = imported.report?.skipped as unknown[] | undefined;
    void vscode.window.setStatusBarMessage(
      `X4 Forge: adopted "${folderName}" into the canvas${skipped?.length ? ` (${skipped.length} file(s) preserved as-is)` : ""}.`, 8000);
    log(`adopted folder "${folderName}" into canvas (CAS ok)`);
  } catch (err) {
    showBackendError(`Adopt into canvas failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// B58b — cross-mod conflict projection: the EXISTING Extension Doctor / override-map
// engine surfaced as native IDE diagnostics (separate collection from mod-folder
// validation so the two never clear each other).
// ---------------------------------------------------------------------------

let conflictCollection: vscode.DiagnosticCollection | null = null;

async function checkModConflicts(context: vscode.ExtensionContext): Promise<void> {
  const finish = beginNativeOperation('native.command');
  let outcome: ForgePerformanceOutcome = 'ok';
  try {
    const handle = await ensureBackend(context);
    if (!handle.owned || !handle.token) {
      void vscode.window.showInformationMessage("X4 Forge: attached to an externally-run Forge — open its Diagnostics → Install tab for the conflict scan.");
      return;
    }
    const res = await fetch(`${handle.baseUrl}/api/agent/extension-doctor`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    const data = (await res.json()) as {
      extensionsRoot?: string;
      extensionsScanned?: number;
      counts?: Record<string, number>;
      findings?: Array<{ severity: string; code?: string; filePath?: string; message: string }>;
      error?: string;
    };
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

    conflictCollection ??= vscode.languages.createDiagnosticCollection("x4forge-conflicts");
    context.subscriptions.push(conflictCollection);
    conflictCollection.clear();

    const extRootParent = data.extensionsRoot ? path.dirname(data.extensionsRoot) : null;
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const f of data.findings || []) {
      if (!extRootParent || !f.filePath) continue;
      const abs = path.join(extRootParent, ...f.filePath.split("/"));
      const diag = new vscode.Diagnostic(
        new vscode.Range(0, 0, 0, 200),
        f.message,
        DIAG_SEVERITY[f.severity] ?? vscode.DiagnosticSeverity.Information,
      );
      diag.source = "x4forge-conflicts";
      if (f.code) diag.code = f.code;
      const list = byFile.get(abs) || [];
      list.push(diag);
      byFile.set(abs, list);
    }
    for (const [abs, list] of byFile) conflictCollection.set(vscode.Uri.file(abs), list);

    const c = data.counts || {};
    log(`conflict scan: ${data.extensionsScanned ?? 0} extensions — ${c.error || 0} error(s), ${c.warning || 0} warning(s), ${c.info || 0} info`);
    void vscode.window.setStatusBarMessage(
      `X4 Forge conflicts: ${data.extensionsScanned ?? 0} extensions scanned — ${c.error || 0} error(s), ${c.warning || 0} warning(s) (details in Problems).`,
      10000,
    );
  } catch (err) {
    outcome = 'error';
    conflictCollection?.clear();
    showBackendError(`Check Mod Conflicts failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    finish(outcome);
  }
}

async function saveSelectionToPatternLibrary(context: vscode.ExtensionContext): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showInformationMessage("X4 Forge: Open an XML or Lua editor and select code to save as a pattern.");
    return;
  }
  const selectedText = editor.document.getText(editor.selection);
  if (!selectedText.trim()) {
    void vscode.window.showInformationMessage("X4 Forge: Select non-empty XML or Lua code before saving to the pattern library.");
    return;
  }

  const inferredDomain = inferPatternDomainFromEditor(
    editor.document.fileName,
    editor.document.languageId,
    selectedText,
  );
  const fileBase = path.basename(editor.document.fileName || "selection", path.extname(editor.document.fileName || ""));
  const title = await vscode.window.showInputBox({
    title: "Save Selection to X4 Forge Pattern Library",
    prompt: "Pattern title",
    value: `${fileBase} pattern`.replace(/[_-]+/g, " ").trim(),
    ignoreFocusOut: true,
  });
  if (title === undefined || !title.trim()) return;

  const suggestedId = slugifyPatternId(title);
  const id = await vscode.window.showInputBox({
    title: "Pattern ID",
    prompt: "Unique ASCII ID ([A-Za-z0-9_.-])",
    value: suggestedId,
    ignoreFocusOut: true,
  });
  if (id === undefined || !id.trim()) return;

  const domainItems = [
    { label: inferredDomain, description: "Inferred from active editor" },
    ...PATTERN_COMMAND_DOMAINS
      .filter(d => d !== inferredDomain)
      .map(d => ({ label: d, description: "X4 pattern domain" })),
  ];
  const domainPick = await vscode.window.showQuickPick(domainItems, {
    title: "Select Pattern Domain",
    placeHolder: `Inferred: ${inferredDomain}`,
    ignoreFocusOut: true,
  });
  if (!domainPick) return;
  const domain = domainPick.label as PatternCommandDomain;

  const intentSignature = await vscode.window.showInputBox({
    title: "Intent Signature",
    prompt: "Normalized intent key used to group competing canonical patterns",
    value: defaultIntentSignature(domain, id),
    ignoreFocusOut: true,
  });
  if (intentSignature === undefined || !intentSignature.trim()) return;

  const rationale = await vscode.window.showInputBox({
    title: "Rationale (optional)",
    prompt: "Why this X4 idiom is safe, fast, or preferred",
    value: "",
    ignoreFocusOut: true,
  });
  if (rationale === undefined) return;

  const built = buildPatternRecordPayload({
    id,
    domain,
    title,
    intentSignature,
    snippetBody: selectedText,
    rationale,
    filePath: editor.document.fileName,
    languageId: editor.document.languageId,
  });
  if (built.ok === false) {
    showBackendError(built.error);
    return;
  }

  const finish = beginNativeOperation("native.command");
  let outcome: ForgePerformanceOutcome = "ok";
  try {
    const handle = await ensureBackend(context);
    if (!handle.owned || !handle.token) {
      void vscode.window.showInformationMessage(
        "X4 Forge: attached to an externally-run Forge without a write credential. Use Studio WikiBrowser or Canvas to record patterns there.",
      );
      return;
    }
    const res = await fetch(`${handle.baseUrl}/api/agent/patterns/record`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${handle.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(built.payload),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      error?: string;
      pattern?: { id: string; status: string; version: number };
      portability?: { portable: boolean; violations?: string[] };
    };
    if (!res.ok) {
      outcome = "error";
      showBackendError(data.error || `HTTP ${res.status}`);
      return;
    }
    const saved = data.pattern;
    if (data.portability?.portable === false) {
      const reasons = (data.portability.violations || []).join("; ");
      void vscode.window.showWarningMessage(
        `X4 Forge: Saved pattern "${saved?.id || id}" as draft (portability check flagged: ${reasons || "mod-private reference"}).`,
      );
    } else {
      void vscode.window.showInformationMessage(
        `X4 Forge: Saved pattern "${saved?.id || id}" (${saved?.status || "draft"} v${saved?.version ?? 1}) to shared WAL library.`,
      );
    }
  } catch (err) {
    outcome = "error";
    showBackendError(`Save pattern failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    finish(outcome);
  }
}

export async function deactivate(): Promise<void> {
  devReloadWatcher?.dispose();
  devReloadWatcher = undefined;
  try {
    const result = nativePerformanceHost?.dispose();
    if (result?.ok && !result.status.collectionActive && !result.status.collectionCleanupUnconfirmed && !result.status.ownedTimerCount
      && !result.status.failedTimerCount && !result.status.eventLoopDelayMonitoring) nativePerformanceHost = undefined;
  } catch { /* retain uncertain owner rather than overwrite it */ }
  const generation = backendStopGeneration;
  stopOwnedSidecar("extension deactivate");
  try {
    await Promise.race([
      awaitManagedSidecarRetirement(generation),
      new Promise<void>(resolve => setTimeout(resolve, 2_500)),
    ]);
  } catch { /* supervisor + OS job handle force cleanup */ }
  try {
    const { allowsDiscoveryForMode, pruneDeadInstances } = await import("../../src/lib/instanceDiscovery.js");
    if (allowsDiscoveryForMode(process.env.X4_FORGE_MODE)) pruneDeadInstances();
  } catch { /* best-effort deactivate discovery cleanup */ }
}
