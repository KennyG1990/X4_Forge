#!/usr/bin/env node
/** Deterministic MCP discovery, narrowing, fail-closed, and recovery checks for B115/W1. */

import assert from 'assert/strict';
import crypto from 'crypto';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import {
  FORGE_CAPABILITIES,
  buildForgeCapabilityContract,
  findForgeCapability,
  type ForgeCapabilityDescriptorV1,
} from '../src/lib/forgeCapabilities';
import type { LiteralTextLookupRequest, LiteralTextLookupResult } from '../src/lib/literalTextLookup';
import type { XmlReferenceMapResult, XmlReferenceStatus } from '../src/lib/xmlReferenceGraph';
import type { ForgeCpuProfileReport, ForgePerformanceResourceSample, ForgePerformanceSnapshot } from '../src/lib/forgePerformance';
import type { ForgeBackendPerformanceStatus } from '../src/server/forgePerformance';
import { FORGE_PERFORMANCE_HISTOGRAM_MS } from '../src/lib/forgePerformance';
import type { NativeBrokerView } from '../src/server/nativePerformanceBroker';

const PERFORMANCE_TOOLS = ['get_forge_performance', 'start_forge_performance_capture', 'profile_forge_backend'];
const DIAGNOSTIC_READ_TOOLS = [
  'list_action_history',
  'get_compile_result',
  'get_last_validation_verdict',
  'get_mod_proof',
  'get_agent_brief',
  'get_reference_status',
  'search_reference_symbols',
  'read_reference_file',
  'search_x4_objects',
  'simulate_xml_diff',
  'diagnose_game_log',
  'suggest_expression_completions',
  'get_mod_dependency_graph',
  'get_extension_override_map',
  'list_patch_targets',
  'synthesize_xml_patch',
  'get_galaxy_map',
  'check_xml_round_trip',
  'suggest_quick_fixes',
  'prepare_warning_suppression',
  'verify_release_artifact',
  'search_workspace_symbols',
  'read_action_history_blob',
  'derive_external_api_contract',
  'list_external_api_contracts',
  'read_extension_file',
  'read_patch_base_content',
  'complete_xpath_selector',
  'get_reference_coverage',
  'list_override_order_issuers',
  'list_reference_aiscripts',
  'preview_x4_ui_lua',
  'list_lua_ui_snippets',
  'harvest_vanilla_ui_menus',
  'prepare_bug_report',
  'query_forge_knowledge',
  'get_forge_health_card',
  'preview_forge_probe',
  'get_live_forge_state',
  'get_workspace_domain',
  'get_ai_spend_status',
  'preview_contract_glue',
  'audit_workspace_patches',
  'inspect_schema_domain',
  'list_reference_manifest_files',
  'get_live_bridge_state',
  'get_runtime_control_status',
  'analyze_cue_telemetry',
  'get_game_log_status',
  'get_studio_preferences',
  'get_driver_lease',
  'manage_driver_lease',
  'critique_md_graph',
  'explain_md_graph',
  'simulate_md_graph',
  'diagnose_workspace_nodes',
  'search_pattern_library',
  'export_pattern_library',
  'record_pattern_candidate',
  'record_pattern_receipt',
  'revert_pattern_promotion',
  'sync_pattern_library',
];

const MD_NAVIGATION_TOOL = 'navigate_md_script';
const MD_NAVIGATION_ID = 'project.md.navigation';
const MD_NAVIGATION_ROUTE = '/api/agent/project/md-navigation';
const MD_NAVIGATION_SCOPE = 'authored-md-snapshot';
const MD_NAVIGATION_CALLER = '<mdscript name="Caller"><cues><cue name="Start"><actions><signal_cue cue="md.Provider.Action"/></actions></cue></cues></mdscript>';
const MD_NAVIGATION_PROVIDER = '<mdscript name="Provider"><cues><cue name="Action"/></cues></mdscript>';
const MD_NAVIGATION_ARGS = {
  project: { id: 'Forge_MdFixture', name: 'MD fixture', files: [
    { path: 'md/Caller.xml', content: MD_NAVIGATION_CALLER },
    { path: 'md\\Provider-Alias.xml', content: MD_NAVIGATION_PROVIDER },
    { path: 'aiscripts/Unrelated.xml', content: '<aiscript name="Unrelated"/>' },
    { path: 't/Omitted.xml' },
  ] },
  path: 'md/Caller.xml', offset: MD_NAVIGATION_CALLER.indexOf('Action') + 1, mode: 'definition',
};
const MD_NAVIGATION_COLUMN = MD_NAVIGATION_PROVIDER.indexOf('Action');
const MD_NAVIGATION_LOCATION = {
  file: 'md/Provider-Alias.xml',
  start: { line: 0, column: MD_NAVIGATION_COLUMN },
  end: { line: 0, column: MD_NAVIGATION_COLUMN + 'Action'.length },
};
const AI_NAVIGATION_ARGS = {
  project: { id: 'Forge_AiFixture', name: 'AI fixture', files: [
    { path: 'aiscripts/Forge.Caller.xml', content: '<aiscript name="Forge.Caller"><actions><run_script name="\'Forge.Target\'"/></actions></aiscript>' },
    { path: 'aiscripts\\Forge.Target.xml', content: '<aiscript name="Forge.Target"/>' },
    { path: 'md/Omitted.xml' },
    { path: 'md/Unrelated.xml', content: '<mdscript name="Unrelated"/>' },
  ] },
  path: 'aiscripts/Forge.Caller.xml', offset: 59, mode: 'definition',
};
const AUTHORED_NAVIGATION_FIXTURES = [
  {
    family: 'md', tool: MD_NAVIGATION_TOOL, id: MD_NAVIGATION_ID, route: MD_NAVIGATION_ROUTE,
    scope: MD_NAVIGATION_SCOPE, schemaVersion: 'forge.md-navigation.v1', args: MD_NAVIGATION_ARGS,
    location: MD_NAVIGATION_LOCATION, directory: 'md', wrongFamilyPath: 'aiscripts/Unrelated.xml',
    allowed: 'md-navigation', readOnly: 'md-navigation-read-only',
  },
  {
    family: 'ai', tool: 'navigate_ai_script', id: 'project.ai.navigation', route: '/api/agent/project/ai-navigation',
    scope: 'authored-ai-snapshot', schemaVersion: 'forge.ai-navigation.v1', args: AI_NAVIGATION_ARGS,
    location: { file: 'aiscripts/Forge.Target.xml', start: { line: 0, column: 16 }, end: { line: 0, column: 28 } },
    directory: 'aiscripts', wrongFamilyPath: 'md/Unrelated.xml',
    allowed: 'ai-navigation', readOnly: 'ai-navigation-read-only',
  },
] as const;
type AuthoredNavigationFixture = (typeof AUTHORED_NAVIGATION_FIXTURES)[number];
const EXPLICIT_ONLY_MCP_CAPABILITIES = new Set<string>([
  ...AUTHORED_NAVIGATION_FIXTURES.map(fixture => fixture.id),
  'performance.native.read', 'performance.native.collect', 'performance.native.stop',
  'configuration.access.request', 'configuration.access.status',
  'configuration.apply', 'configuration.preview', 'configuration.read', 'configuration.status',
  'deploy.apply', 'deploy.preview', 'deploy.status', 'deploy.undo',
  'release.nexus.prepare', 'release.steam.adopt', 'release.steam.prepare', 'release.steam.verify', 'reviews.warning.revoke',
  'bulk.transform.apply', 'bulk.transform.preview',
  'files.delete', 'files.delete.dir', 'files.inventory.read', 'files.list', 'files.read', 'files.restore', 'files.scaffold', 'files.write',
  'history.revert', 'project.md.rename', 'rules.suppression.apply',
  'snapshots.create', 'snapshots.delete', 'snapshots.list', 'snapshots.restore',
  'workspace.domain.write', 'workspace.mod.drift', 'workspace.mod.import',
]);
const AUTHORED_NAVIGATION_SECRET = 'PRIVATE SOURCE MUST NOT LEAK';
const AUTHORED_NAVIGATION_REDIRECT_SINK = '/fixture-authored-navigation-redirect';


const EXPECTED_TOOLS = [
  'validate_mod',
  'list_schema_domains',
  'get_workspace',
  'compile_workspace',
  'author_check',
  'stage_and_validate',
  'readiness',
  'runtime_debugger',
  'lookup_text',
  'check_expression',
  'inspect_expression',
  'get_xml_references',
  ...PERFORMANCE_TOOLS,
  'check_conflicts',
  'check_patch_readiness',
  'explain_element',
  ...DIAGNOSTIC_READ_TOOLS,
];
const LEGACY_TOOLS = EXPECTED_TOOLS.filter(tool => !['runtime_debugger', 'lookup_text', 'check_expression', 'inspect_expression', 'get_xml_references', ...PERFORMANCE_TOOLS, ...DIAGNOSTIC_READ_TOOLS].includes(tool));
const READ_TOOLS = [
  'list_schema_domains', 'get_workspace', 'readiness', 'runtime_debugger', 'lookup_text',
  'check_expression', 'inspect_expression', 'get_xml_references', ...PERFORMANCE_TOOLS,
  'check_conflicts', 'explain_element',
  'list_action_history', 'get_last_validation_verdict', 'get_mod_proof', 'get_agent_brief',
  'get_reference_status', 'search_reference_symbols', 'read_reference_file', 'search_x4_objects', 'simulate_xml_diff', 'diagnose_game_log',
  'suggest_expression_completions', 'get_mod_dependency_graph', 'get_extension_override_map', 'list_patch_targets', 'synthesize_xml_patch', 'get_galaxy_map',
  'check_xml_round_trip', 'suggest_quick_fixes', 'prepare_warning_suppression', 'verify_release_artifact', 'search_workspace_symbols', 'read_action_history_blob',
  'derive_external_api_contract', 'list_external_api_contracts', 'read_extension_file', 'read_patch_base_content', 'complete_xpath_selector', 'get_reference_coverage', 'list_override_order_issuers', 'list_reference_aiscripts', 'preview_x4_ui_lua', 'list_lua_ui_snippets', 'harvest_vanilla_ui_menus',
  'prepare_bug_report', 'query_forge_knowledge', 'get_forge_health_card', 'preview_forge_probe', 'get_live_forge_state', 'get_workspace_domain',
  'get_ai_spend_status', 'preview_contract_glue', 'audit_workspace_patches', 'inspect_schema_domain',
  'list_reference_manifest_files', 'get_live_bridge_state', 'get_runtime_control_status', 'analyze_cue_telemetry', 'get_game_log_status',
  'get_studio_preferences', 'get_driver_lease', 'critique_md_graph', 'explain_md_graph', 'simulate_md_graph', 'diagnose_workspace_nodes',
  'search_pattern_library', 'export_pattern_library',
];
const WRITE_TOOLS = [
  'validate_mod', 'list_schema_domains', 'get_workspace', 'compile_workspace', 'author_check',
  'stage_and_validate', 'readiness', 'runtime_debugger', 'lookup_text', 'check_expression', 'inspect_expression', 'get_xml_references', ...PERFORMANCE_TOOLS, 'check_conflicts', 'explain_element',
  ...DIAGNOSTIC_READ_TOOLS,
];
const CUSTOM_TOOLS = ['validate_mod', 'list_schema_domains', 'author_check', 'stage_and_validate', 'explain_element'];
const MCP_KEY = `x4fk_${'a'.repeat(64)}`;
const MCP_WORKSPACE_ID = 'ws_111111111111111111111111';
const EFFECTIVE_API_VERSION = '2026-08-01.agent-effective.v1';
const EFFECTIVE_SCHEMA_VERSION = 'forge.agent-capability-authority.v1';
const ROUTE_POLICY_VERSION = 'forge.route-dispositions.v4';
const RUNTIME_EXPECT_MAX_LENGTH = 256;
const RUNTIME_MAX_COUNT = 1_000_000;
const TEXT_LOOKUP: LiteralTextLookupRequest = { page: 90001, id: 7, language: 49, scope: 'reference' };
const TEXT_FOUND: LiteralTextLookupResult = {
  ...TEXT_LOOKUP, status: 'found', selectedLanguage: 49, authored: '  Fixture & text  ', text: '  Fixture & text  ',
  source: { file: 't/0001-L049.xml', line: 3, column: 5 },
};

const EXPRESSION_INSPECTION_INPUT = { expression: ' \tplayer.ship.sector\r\n' };
const EXPRESSION_INSPECTION_RESOLVED = {
  expression: 'player.ship.sector',
  status: 'resolved',
  steps: [
    { segment: 'player', start: 0, end: 6, kind: 'keyword', confidence: 'declared' },
    { segment: 'ship', start: 7, end: 11, kind: 'property', confidence: 'declared', owner: 'player', property: 'ship', datatype: 'ship', inherited: false },
    { segment: 'sector', start: 12, end: 18, kind: 'property', confidence: 'declared', owner: 'object', property: 'sector', datatype: 'sector', inherited: true },
  ],
  resultType: 'sector',
};

const EXPRESSION_INSPECTION_BAD_RESULTS = {
  'inspect-truncated': { ...EXPRESSION_INSPECTION_RESOLVED, steps: EXPRESSION_INSPECTION_RESOLVED.steps.slice(0, 1) },
  'inspect-contradictory': { ...EXPRESSION_INSPECTION_RESOLVED, resultType: 'ship' },
  'inspect-discontinuous': { ...EXPRESSION_INSPECTION_RESOLVED, steps: EXPRESSION_INSPECTION_RESOLVED.steps.filter((_, index) => index !== 1) },
  'inspect-unestablished': {
    ...EXPRESSION_INSPECTION_RESOLVED,
    steps: EXPRESSION_INSPECTION_RESOLVED.steps.map((step, index) => index === 0 ? { ...step, confidence: 'unestablished' } : step),
  },
};

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>).sort().map(key =>
      `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('MCP selftest server did not bind a TCP port.');
  return address.port;
}

async function stop(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

interface JsonRpcMessage {
  id?: number | string;
  method?: string;
  result?: { tools?: any[]; content?: Array<{ type?: string; text?: string }>; isError?: boolean };
  error?: { code?: number; message?: string };
}

export interface McpClient {
  child: ChildProcessWithoutNullStreams;
  receivedMessages: readonly JsonRpcMessage[];
  initializeResult: JsonRpcMessage;
  request(method: string, params?: unknown, timeoutMs?: number): Promise<JsonRpcMessage>;
  waitForNotification(method: string, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

async function startMcp(baseUrl: string, auth: { key?: string; workspaceId?: string } = {}, privateReplay = false): Promise<McpClient> {
  const child = spawn(process.execPath, [...(privateReplay ? ['--max-old-space-size=512'] : []), path.join(process.cwd(), 'vscode-extension', 'mcp', 'x4forge-mcp.cjs')], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ...(privateReplay ? { NODE_OPTIONS: '--max-old-space-size=512' } : {}),
      X4FORGE_URL: baseUrl,
      X4FORGE_KEY: auth.key ?? MCP_KEY,
      X4FORGE_WORKSPACE_ID: auth.workspaceId ?? MCP_WORKSPACE_ID,
      X4FORGE_CAPABILITY_RETRY_MS: '100',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let buffer = '';
  let stderr = '';
  const notifications: string[] = [];
  const receivedMessages: JsonRpcMessage[] = [];
  let nextId = 1;
  let privateOutputBytes = 0, privateOverflow = false;
  const privateOutput = (value: string) => {
    if (!privateReplay) return true;
    privateOutputBytes += Buffer.byteLength(value);
    if (privateOutputBytes <= 1048576) return true;
    privateOverflow = true; child.stdin.end(); return false;
  };
  const pending = new Map<number, { resolve: (message: JsonRpcMessage) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  if (privateReplay) child.once('error', () => {
    for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(new Error('Private MCP child could not start.')); }
    pending.clear();
  });

  child.stderr.on('data', value => { if (privateOutput(value)) stderr += value; });
  child.stdout.on('data', value => {
    if (!privateOutput(value)) return;
    buffer += value;
    while (buffer.includes('\n')) {
      const newline = buffer.indexOf('\n');
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message: JsonRpcMessage;
      try { message = JSON.parse(line) as JsonRpcMessage; } catch { continue; }
      receivedMessages.push(message);
      if (typeof message.method === 'string' && message.id === undefined) {
        notifications.push(message.method);
        continue;
      }
      if (typeof message.id !== 'number') continue;
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  });
  child.once('exit', code => {
    for (const [id, waiter] of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`MCP exited ${code ?? 'unknown'} while waiting for request ${id}. stderr=${stderr}`));
    }
    pending.clear();
  });

  const client = {
    child,
    receivedMessages,
    initializeResult: {} as JsonRpcMessage,
    request(method, params = {}, timeoutMs = 6_000) {
      const id = nextId++;
      return new Promise<JsonRpcMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP ${method} timed out. stderr=${stderr}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    async waitForNotification(method: string, timeoutMs = 3_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const index = notifications.indexOf(method);
        if (index >= 0) {
          notifications.splice(index, 1);
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error(`MCP notification ${method} timed out. received=${notifications.join(',')} stderr=${stderr}`);
    },
    async close() {
      if (child.exitCode !== null) return;
      child.stdin.end();
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { child.kill(); resolve(); }, 2_000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    },
  } satisfies McpClient;
  try {
    const initialized = await client.request('initialize');
    assert.ok(initialized.result, 'MCP initialize failed');
    client.initializeResult = initialized;
    assert.equal((initialized.result as any)?.capabilities?.tools?.listChanged, true,
      'dynamic MCP inventory must advertise tools.listChanged');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    if (privateReplay) assert.equal(privateOverflow, false, 'Private MCP output exceeded its bound.');
    return client;
  } catch (error) { if (privateReplay) await client.close(); throw error; }
}

/** Existing stdio owner reused by the real public replay, with no live/default fallback. */
export async function startPrivateNativeReplayMcp(baseUrl: string, auth: { key: string; workspaceId: string }): Promise<McpClient> {
  const url = new URL(baseUrl);
  assert.equal(url.protocol, 'http:'); assert.equal(url.hostname, '127.0.0.1');
  assert.ok(url.port && !['3000', '3001', '3100', '3101'].includes(url.port));
  assert.equal(url.pathname, '/'); assert.equal(url.search, ''); assert.equal(url.hash, '');
  assert.equal(url.username, ''); assert.equal(url.password, '');
  assert.ok(auth.key.startsWith('x4fk_')); assert.match(auth.workspaceId, /^ws_[a-f0-9]{24}$/);
  return startMcp(baseUrl, auth, true);
}

async function toolsFor(client: McpClient): Promise<any[]> {
  const message = await client.request('tools/list');
  assert.equal(message.error, undefined, message.error?.message);
  assert.ok(Array.isArray(message.result?.tools), 'MCP tools/list omitted tools');
  const tools = message.result!.tools!;
  for (const tool of tools) {
    assert.equal(typeof tool?.description, 'string', `MCP tool ${String(tool?.name || '<unnamed>')} omitted description`);
    assert.ok(tool?.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema),
      `MCP tool ${String(tool?.name || '<unnamed>')} omitted object inputSchema`);
    assert.equal(tool.inputSchema.type, 'object',
      `MCP tool ${String(tool?.name || '<unnamed>')} must advertise an object root input schema`);
    assert.equal(tool.inputSchema.additionalProperties, false,
      `MCP tool ${String(tool?.name || '<unnamed>')} must advertise a closed root input schema`);
  }
  const authorCheck = tools.find(tool => tool.name === 'author_check');
  if (authorCheck) {
    assert.equal(authorCheck.inputSchema?.properties?.files?.items?.additionalProperties, false,
      'author_check draft-file items must reject undeclared fields');
    assert.equal(authorCheck.inputSchema?.properties?.files?.items?.type, 'object',
      'author_check draft-file items must advertise object validation');
  }
  const xmlReferences = tools.find(tool => tool.name === 'get_xml_references');
  if (xmlReferences) {
    assert.deepEqual(xmlReferences.inputSchema.required, ['focus']);
    assert.equal(xmlReferences.inputSchema.properties.focus.additionalProperties, false,
      'XML reference focus must reject undeclared fields');
    for (const excluded of ['workspace', 'project', 'includeSource', 'fromPath', 'sourceFolder', 'apply']) {
      assert.equal(xmlReferences.inputSchema.properties[excluded], undefined,
        `curated XML reference input must not accept ${excluded}`);
    }
  }
  for (const name of PERFORMANCE_TOOLS) {
    const tool = tools.find(candidate => candidate.name === name);
    if (!tool) continue;
    assert.match(tool.description, /backend/i, `${name} must identify its actual producer`);
    assert.match(tool.description, /Projection limit:/, `${name} must disclose its partial surface`);
    for (const excluded of ['workspace', 'fromPath', 'sourceFolder', 'command', 'rawProfile', 'persist']) {
      assert.equal(tool.inputSchema.properties[excluded], undefined, `${name} must not accept ${excluded}`);
    }
  }
  return tools;
}

async function withMcp<T>(
  baseUrl: string,
  run: (client: McpClient) => Promise<T>,
  auth?: { key?: string; workspaceId?: string },
): Promise<T> {
  const client = await startMcp(baseUrl, auth);
  try { return await run(client); } finally { await client.close(); }
}

type Mode = 'live' | 'read' | 'write' | 'legacy' | 'malformed' | 'current-missing' | 'unknown-envelope' | 'primitive' |
  'wrong-hash' | 'unauthorized' | 'forbidden' | 'incomplete' | 'duplicate-id' | 'binding-collision' |
  'fixed-body-type' | 'mcp-alias-collision' | 'extra-field' | 'api-path' | 'api-dot-path' | 'open-input' | 'hung' | 'outage' |
  'narrowed' | 'alias-narrowed' | 'v2' | 'wrong-workspace' | 'authority-wrong-hash' | 'effective-malformed' |
  'effective-missing' | 'effective-expanded' | 'expression-check-only' |
  'md-navigation' | 'md-navigation-read-only' | 'ai-navigation' | 'ai-navigation-read-only';
let mode: Mode = 'live';
let endpointMode: 'normal' | 'invalid-json' | 'empty-json' | 'missing-fields' | 'missing-workspace-snapshot' | 'compile-invalid' | 'compile-contradictory' | 'compile-missing-ok' |
  'inspect-unavailable' | 'inspect-invalid-span' | keyof typeof EXPRESSION_INSPECTION_BAD_RESULTS |
  'xml-wrong-schema' | 'xml-wrong-workspace' | 'xml-invalid-status' | 'xml-invalid-location' | 'xml-output-budget' |
  'performance-missing-metric' | 'performance-foreign-producer' | 'performance-invalid-coverage' | 'performance-private-module' |
  'performance-profile-disabled' | 'performance-profile-busy' | 'performance-profile-cooldown' | 'performance-http-conflict' | 'performance-http-cooldown' |
  'performance-missing-overhead-cost' | 'performance-invalid-overhead-scope' | 'performance-missing-cleanup-status' |
  'performance-http-cleanup' | 'performance-http-status-mismatch' | 'performance-http-invalid-failure' = 'normal';
const contract = buildForgeCapabilityContract(sha256);
const wrongHashContract = {
  ...contract,
  contractHash: `${contract.contractHash[0] === '0' ? '1' : '0'}${contract.contractHash.slice(1)}`,
};
const validationV1 = FORGE_CAPABILITIES.find(capability => capability.id === 'project.validate')!;
const aliasNarrowedValidationV1 = {
  ...validationV1,
  surfaces: {
    ...validationV1.surfaces,
    mcp: validationV1.surfaces.mcp.filter(projection => projection.id === 'validate_mod'),
  },
} as ForgeCapabilityDescriptorV1;
const validationV2 = { ...validationV1, version: 2 } as unknown as ForgeCapabilityDescriptorV1;
const duplicateIdV2 = {
  ...validationV1,
  version: 2,
  apiBindings: validationV1.apiBindings.map(binding => ({ ...binding, path: `${binding.path}/v2` })),
  surfaces: { ...validationV1.surfaces, mcp: [] },
} as ForgeCapabilityDescriptorV1;
const duplicateIdContract = buildForgeCapabilityContract(sha256, [validationV1, duplicateIdV2]);
const bindingCollisionCapability = {
  ...validationV1,
  id: 'project.validationcollision',
  surfaces: { ...validationV1.surfaces, mcp: [] },
} as ForgeCapabilityDescriptorV1;
const bindingCollisionContract = buildForgeCapabilityContract(sha256, [validationV1, bindingCollisionCapability]);
const fixedBodyTypeCapability = {
  ...validationV1,
  inputSchema: {
    ...validationV1.inputSchema,
    properties: {
      ...validationV1.inputSchema.properties,
      recordBaseline: { type: 'string' },
    },
  },
} as ForgeCapabilityDescriptorV1;
const fixedBodyTypeContract = buildForgeCapabilityContract(sha256, [fixedBodyTypeCapability]);
const mcpAliasCollisionCapability = {
  ...validationV1,
  id: 'project.validatealiascollision',
  apiBindings: validationV1.apiBindings.map(binding => ({ ...binding, path: `${binding.path}/alias-collision` })),
} as ForgeCapabilityDescriptorV1;
const mcpAliasCollisionContract = buildForgeCapabilityContract(sha256, [validationV1, mcpAliasCollisionCapability]);
const effectiveOrphanCapability = {
  ...validationV1,
  id: 'project.validationorphan',
  apiBindings: validationV1.apiBindings.map(binding => ({ ...binding, path: `${binding.path}/effective-orphan` })),
  surfaces: { ...validationV1.surfaces, mcp: [] },
} as ForgeCapabilityDescriptorV1;
const extraFieldContract = { ...contract, generatedAt: '2030-01-01T00:00:00.000Z' };
const invalidPathCapability = {
  ...validationV1,
  apiBindings: validationV1.apiBindings.map(binding => ({ ...binding, path: `${binding.path}?decoy=1` })),
} as ForgeCapabilityDescriptorV1;
const invalidPathContract = buildForgeCapabilityContract(sha256, [invalidPathCapability]);
const traversalPathCapability = {
  ...validationV1,
  apiBindings: validationV1.apiBindings.map(binding => ({ ...binding, path: `${binding.path}/../hidden` })),
} as ForgeCapabilityDescriptorV1;
const traversalPathContract = buildForgeCapabilityContract(sha256, [traversalPathCapability]);
const workspaceRead = FORGE_CAPABILITIES.find(capability => capability.id === 'workspace.read')!;
const openInputCapability = {
  ...workspaceRead,
  inputSchema: { type: 'object', properties: {}, additionalProperties: true },
} as ForgeCapabilityDescriptorV1;
const openInputContract = buildForgeCapabilityContract(sha256, [openInputCapability]);
const incompleteContract = buildForgeCapabilityContract(sha256, [{
  id: 'project.validate',
  version: 1,
  effects: ['read'],
  apiBindings: [],
  surfaces: {},
} as unknown as ForgeCapabilityDescriptorV1]);
type Constraint = { capabilityIdentities: string[]; allowedEffects: string[] };
const customConstraint: Constraint = {
  capabilityIdentities: ['project.validate@1'],
  allowedEffects: ['read', 'analyze', 'audit-write', 'audit-retention-delete'],
};

const checkerConstraint: Constraint = {
  capabilityIdentities: ['expression.check@1'],
  allowedEffects: ['read', 'analyze'],
};

function authoredNavigationEvidence(fixture: AuthoredNavigationFixture, body: typeof MD_NAVIGATION_ARGS) {
  const inputHash = sha256(JSON.stringify([body.project.id, body.project.files.map(file => [file.path, file.content ?? null])]));
  return {
    schemaVersion: fixture.schemaVersion, workspaceId: MCP_WORKSPACE_ID, inputHash,
    scope: fixture.scope, modId: body.project.id, sourceHash: inputHash, sourceHashScope: fixture.scope,
  };
}
type AuthoredNavigationFixtureEvidence = ReturnType<typeof authoredNavigationEvidence>;
const resolvedAuthoredNavigation = (base: AuthoredNavigationFixtureEvidence, fixture: AuthoredNavigationFixture): Record<string, unknown> =>
  ({ ...base, status: 'resolved', locations: [fixture.location] });
let authoredNavigationReply = resolvedAuthoredNavigation;
let authoredNavigationHttp: 'success' | 'redirect' | 'denied' = 'success';

function effectiveAuthority(
  scope: 'read' | 'write' | 'deploy',
  constraint: Constraint | null = null,
  effectiveCapabilities?: ForgeCapabilityDescriptorV1[],
): Record<string, unknown> {
  const allowedEffects = new Set(constraint?.allowedEffects || []);
  const selected = new Set(constraint?.capabilityIdentities || []);
  const capabilities = effectiveCapabilities || FORGE_CAPABILITIES.filter(capability => {
    if (!capability.access.agentScopes.some(candidate => candidate === scope)) return false;
    if (EXPLICIT_ONLY_MCP_CAPABILITIES.has(capability.id) && constraint === null) return false;
    if (capability.access.public || constraint === null) return true;
    return selected.has(`${capability.id}@${capability.version}`) && capability.effects.every(effect => allowedEffects.has(effect));
  });
  const effectiveIdentities = new Set(capabilities.map(capability => `${capability.id}@${capability.version}`));
  const exclusions = FORGE_CAPABILITIES.flatMap(capability => {
    const identity = `${capability.id}@${capability.version}`;
    if (effectiveIdentities.has(identity)) return [];
    if (!capability.access.agentScopes.some(candidate => candidate === scope)) return [{ capabilityIdentity: identity, code: 'CAPABILITY_SCOPE_DENIED' }];
    if (EXPLICIT_ONLY_MCP_CAPABILITIES.has(capability.id) && constraint === null) return [{ capabilityIdentity: identity, code: 'CAPABILITY_NOT_GRANTED' }];
    if (constraint !== null && !selected.has(identity)) return [{ capabilityIdentity: identity, code: 'CAPABILITY_NOT_GRANTED' }];
    const disallowedEffects = capability.effects.filter(effect => !allowedEffects.has(effect));
    return [{ capabilityIdentity: identity, code: 'CAPABILITY_EFFECT_DENIED', disallowedEffects }];
  });
  const unsigned = {
    api_version: EFFECTIVE_API_VERSION,
    authority_schema_version: EFFECTIVE_SCHEMA_VERSION,
    actor: {
      kind: 'agent', label: `${scope} fixture`, keyId: `key_${scope}_fixture`, scope,
      workspaceId: mode === 'wrong-workspace' ? 'ws_222222222222222222222222' : MCP_WORKSPACE_ID,
    },
    route_policy: { version: ROUTE_POLICY_VERSION, hash: 'b'.repeat(64) },
    constraint,
    capability_contract: buildForgeCapabilityContract(sha256, capabilities),
    exclusions,
  };
  return { ...unsigned, authority_hash: sha256(stableStringify(unsigned)) };
}
const routeCalls: Array<{ method: string; path: string; body: unknown }> = [];
const discoveryCalls: Array<{ path: string; authorization?: string; workspaceId?: string }> = [];
type DiscoveryFixturePath = '/api/agent/schema' | '/api/agent/capabilities/effective';
interface DiscoveryFixtureBarrier {
  arrived(): Promise<void>;
  release(nextPath?: DiscoveryFixturePath): DiscoveryFixtureBarrier | undefined;
  dispose(): void;
}
let discoveryFixtureBarrier: {
  path: DiscoveryFixturePath;
  capture(response: http.ServerResponse, resume: () => void): boolean;
} | undefined;

/** Park one pre-header discovery response; its release runs the unchanged fixture handler. */
function armDiscoveryFixtureBarrier(pathname: DiscoveryFixturePath): DiscoveryFixtureBarrier {
  assert.equal(discoveryFixtureBarrier, undefined, 'only one discovery barrier may be armed');
  let response: http.ServerResponse | undefined;
  let continuation: (() => void) | undefined;
  let disposed = false;
  let releaseAttempted = false;
  let releasedPath: DiscoveryFixturePath | undefined;
  let releasedNext: DiscoveryFixtureBarrier | undefined;
  let releaseFailed = false;
  let releaseFailure: unknown;
  let signalArrival!: () => void;
  const arrival = new Promise<void>(resolve => { signalArrival = resolve; });
  const slot = {
    path: pathname,
    capture(nextResponse: http.ServerResponse, resume: () => void) {
      if (disposed || response) return false;
      response = nextResponse;
      continuation = resume;
      signalArrival();
      return true;
    },
  };
  discoveryFixtureBarrier = slot;
  return {
    async arrived() {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          arrival,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Discovery barrier did not observe ${pathname} within 4000 ms.`)), 4_000);
          }),
        ]);
        assert.ok(response && !response.destroyed && !response.headersSent,
          `${pathname} must still be held before response headers`);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    release(nextPath) {
      if (releaseAttempted) {
        assert.equal(nextPath, releasedPath, `${pathname} cannot change its next barrier after release`);
        if (releaseFailed) throw releaseFailure;
        return releasedNext;
      }
      releaseAttempted = true;
      releasedPath = nextPath;
      try {
        assert.ok(!disposed && response && !response.destroyed && !response.headersSent && continuation,
          `${pathname} cannot release an absent, closed or already-released response`);
        const resume = continuation;
        continuation = undefined;
        if (discoveryFixtureBarrier === slot) discoveryFixtureBarrier = undefined;
        // The next one-shot arm is owned before the old handler can issue its response.
        releasedNext = nextPath === undefined ? undefined : armDiscoveryFixtureBarrier(nextPath);
        resume();
        return releasedNext;
      } catch (error) {
        releaseFailed = true;
        releaseFailure = error;
        try { releasedNext?.dispose(); } catch { /* retain the original release failure and owned next gate */ }
        throw error;
      }
    },
    dispose() {
      disposed = true;
      if (discoveryFixtureBarrier === slot) discoveryFixtureBarrier = undefined;
      continuation = undefined;
      try { releasedNext?.dispose(); } finally {
        if (response && !response.writableEnded && !response.destroyed) response.destroy();
      }
    },
  };
}
const runtimeHostileHome = `${process.env.USERPROFILE || 'C:\\Users\\Fixture'}\\private\\debuglog.txt`;
function xmlReferenceFixture(): XmlReferenceMapResult {
  const files = Array.from({ length: 260 }, (_, index) => ({
    id: `project:assets/fixture_${index}.xml`, origin: 'project' as const, path: `assets/fixture_${index}.xml`,
    sha256: 'c'.repeat(64), locationKind: 'authored' as const, complete: true, available: true,
    sourcePaths: [runtimeHostileHome],
    ...(endpointMode === 'xml-output-budget' ? { reason: 'R'.repeat(2048) } : {}),
  }));
  const statuses: XmlReferenceStatus[] = ['ambiguous', 'missing', 'dynamic', 'unsupported', 'incomplete', 'resolved'];
  return {
    ok: false, schemaVersion: 'forge.xml-reference-map.v1', signature: 'd'.repeat(64),
    files, nodes: files.slice(0, 61).map(file => ({ ...file, depth: 1 })),
    edges: Array.from({ length: 123 }, (_, index) => ({
      id: `edge-${index}`, sourceId: files[0].id, kind: 'macro' as const, symbol: `macro_${index}`,
      targetIds: index === 0 ? files.slice(1, 21).map(file => file.id) : [],
      status: statuses[index % statuses.length], reason: 'Keep the authoritative resolution reason.',
      candidates: index === 0 ? files.slice(1, 21).map(file => ({ fileId: file.id, origin: file.origin, path: file.path })) : undefined,
      location: { origin: 'project' as const, path: files[0].path, kind: 'authored' as const, line: 4, column: 9 },
    })),
    coverage: {
      scope: 'Fixture scanned project and lazily reached corpus.', incomingScope: 'Only scanned files, never global completeness.',
      scannedFiles: 260, scannedProjectFiles: 260, scannedReferenceFiles: 0, knownProjectFiles: 260,
      truncated: false, reasons: ['Fixture coverage must survive projection unchanged.'], unsupported: 20, incomplete: 20,
      limits: { maxDepth: 2, maxNodes: 60, maxEdges: 120, maxDocuments: 256, maxDocumentBytes: 2_097_152, maxTotalBytes: 16_777_216, maxPreviewChars: 32_000, maxResponseBytes: 2_097_152 },
    },
    context: { workspaceId: MCP_WORKSPACE_ID, inputMode: 'addressed-workspace', inputFingerprint: 'e'.repeat(64), corpusSignature: 'f'.repeat(64), corpusGeneration: 'fixture-generation', usedSourceSignature: 'a'.repeat(64), nativeSourceFolder: runtimeHostileHome },
    preview: { fileId: files[0].id, origin: 'project', path: files[0].path, sha256: files[0].sha256, content: 'SOURCE PREVIEW MUST NOT LEAK', startLine: 1, truncated: false, locationKind: 'authored' },
  };
}
function performanceSnapshotFixture(): ForgePerformanceSnapshot {
  const resource = (index: number): ForgePerformanceResourceSample => ({
    atUnixMs: 1000 + index, elapsedMs: 2000, cpuUserMicros: null, cpuSystemMicros: null,
    cpuOneCorePercent: null, cpuHostPercent: null, logicalCpuCount: 8, rssBytes: null,
    heapUsedBytes: 100 + index, heapTotalBytes: 200, externalBytes: 0, arrayBuffersBytes: 0,
    uptimeSeconds: 10, eventLoopUtilization: null, eventLoopDelayP50Ms: null,
    eventLoopDelayP95Ms: null, eventLoopDelayMaxMs: null, fps: null, frameIntervalMs: null,
    longTaskDurationMs: null, jsHeapUsedBytes: null,
  });
  return {
    schemaVersion: 'forge.performance.v1', producer: { component: 'backend', scope: 'owned-process', pid: 42, instanceId: 'performance_fixture' },
    enabled: true, disposed: false, startedAtUnixMs: null, capturedAtUnixMs: 2000,
    operations: Array.from({ length: 40 }, (_, index) => ({
      name: `fixture.operation_${index}`, count: 1, outcomes: { ok: 1, error: 0, cancelled: 0, aborted: 0, superseded: 0 },
      totalMs: index + 1, minMs: index + 1, maxMs: index + 1, meanMs: index + 1,
      p50Ms: null, p95Ms: index + 1, p99Ms: index + 1, quantileMethod: 'fixed-histogram-upper-bound',
      histogram: { upperBoundsMs: [100], counts: [1] },
    })),
    recentSlowOperations: Array.from({ length: 20 }, (_, index) => ({
      name: `fixture.operation_${index}`, durationMs: 100 + index, outcome: 'superseded', correlationId: `fixture_${index}`, atUnixMs: null,
    })),
    resources: Array.from({ length: 25 }, (_, index) => resource(index)),
    drops: { disabled: 1, disposed: 0, invalidOperations: 2, invalidResources: 3, operationCapacity: 4, slowOverwrites: 5,
      resourceOverwrites: 6, duplicateFinishes: 7, recorderErrors: 8, snapshotOmissions: 9, staleFinishes: 10 },
    limits: { maxOperations: 128, maxSlowOperations: 64, maxResources: 120, maxSnapshotBytes: 1048576, maxNameChars: 160, maxCorrelationChars: 80, slowOperationMs: 100 },
    selfOverhead: { recordCalls: 40, recordMs: null, snapshotCalls: 1, snapshotMs: null, clockFailures: 2,
      snapshotScope: 'completed-prior-snapshots-including-serialization-and-freeze' },
    coverage: { operations: 'instrumented-boundaries-only', cpuAttribution: 'process-interval-not-exclusive-operation',
      memoryAttribution: 'process-or-host-estimates-not-function-allocations', quantiles: 'histogram-estimates',
      resourceFields: 'null-means-unavailable-or-unsampled', functionProfiles: 'separate-bounded-producer', limitsAre: 'retained-state-not-os-quota' },
  };
}
function performanceControlFixture(): ForgeBackendPerformanceStatus {
  return {
    disposed: false, collectionActive: true, profilingEnabled: true, profileActive: false,
    collectionStartedAtUnixMs: 1000, collectionExpiresAtUnixMs: 61000, intervalMs: 2000,
    resourceSamples: 25, resourceErrors: 2, throttledSamples: 3, counterResets: 4, sampleOverheadMs: 0.5,
    lastResourceError: 'unavailable', eventLoopDelayMonitoring: false, profileCleanupUnconfirmed: false,
    collectionStopDelayMs: null, profileCapturesStarted: 4, profileCapturesSucceeded: 2, profileCapturesFailed: 2,
    collectionCleanupUnconfirmed: true, abortListenerCleanupUnconfirmed: true, ownedTimerCount: 3, failedTimerCount: 1,
    profileRateLimited: 3, profileCooldownRemainingMs: 25000,
    coverage: { backendPid: 42, extensionHost: 'not-this-producer', webview: 'not-this-producer', childProcesses: 'excluded', memory: 'process-not-function', cpu: 'process-interval' },
  };
}
function performanceReportFixture() {
  const cache = { hits: 1, misses: 2, bypasses: 3, evictions: 4, entries: 5, accountedBytes: 600 };
  return {
    ok: true as const, schemaVersion: 'forge.performance.report.v1' as const,
    backend: performanceSnapshotFixture(), control: performanceControlFixture(),
    caches: { projectValidation: { ...cache, lua: { ...cache }, effectiveSchema: { ...cache }, privatePath: runtimeHostileHome } },
    coverage: { native: 'unavailable-not-wired', webview: 'local-current-panel-only', profiling: 'backend-only-explicit-control',
      cacheBytes: 'accounted-not-exact-heap', operations: 'instrumented-boundaries-only' },
    privatePath: runtimeHostileHome,
  };
}
function performanceProfileFixture(): ForgeCpuProfileReport {
  return {
    ok: true, schemaVersion: 'forge.cpu-profile.v1', producer: performanceSnapshotFixture().producer,
    requestedDurationMs: 250, observedDurationMs: 350, delayedStopMs: 100, samplingIntervalMicros: 1000,
    profileDurationMicros: 250000, sampleCount: null, scannedSampleCount: 100,
    functions: Array.from({ length: 40 }, (_, index) => ({ name: `function_${index}`, module: 'src/server/forgePerformance.ts',
      line: index + 1, column: 1, selfSamples: index + 1, selfSampleMicros: null })),
    omitted: { nodes: 1, samples: 2, functions: 3, unknownNodeSamples: 4, invalidNodes: 5, invalidDeltas: 6, redactedLabels: 7 },
    coverage: { process: 'current-backend-only', attribution: 'sampled-self-time-not-exact-operation-cpu', rawProfile: 'not-returned-or-persisted',
      timer: 'event-loop-blockage-can-delay-stop', resourceLimit: 'no-os-heap-quota', samples: 'unavailable' },
  };
}
const server = http.createServer(function serveMcpFixture(request, response): void {
  const barrier = discoveryFixtureBarrier;
  if (barrier && request.url === barrier.path && barrier.capture(response, () => serveMcpFixture(request, response))) return;
  if (request.url === '/api/agent/schema') {
    discoveryCalls.push({
      path: request.url,
      authorization: request.headers.authorization,
      workspaceId: request.headers['x-workspace-id'] as string | undefined,
    });
    if (mode === 'hung') return;
    if (mode === 'outage') {
      response.writeHead(503, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'schema temporarily unavailable' }));
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    const effectiveModes: Mode[] = [
      'live', 'read', 'write', 'narrowed', 'alias-narrowed', 'v2', 'unauthorized', 'forbidden',
      'wrong-workspace', 'authority-wrong-hash', 'effective-malformed', 'effective-missing', 'effective-expanded', 'expression-check-only',
      'md-navigation', 'md-navigation-read-only', 'ai-navigation', 'ai-navigation-read-only',
    ];
    const body = effectiveModes.includes(mode)
      ? { api_version: '2026-07-30.agent.v4', capability_contract: contract }
      : mode === 'duplicate-id'
            ? { api_version: '2026-07-30.agent.v4', capability_contract: duplicateIdContract }
            : mode === 'binding-collision'
              ? { api_version: '2026-07-30.agent.v4', capability_contract: bindingCollisionContract }
              : mode === 'fixed-body-type'
                ? { api_version: '2026-07-30.agent.v4', capability_contract: fixedBodyTypeContract }
                : mode === 'mcp-alias-collision'
                  ? { api_version: '2026-07-30.agent.v4', capability_contract: mcpAliasCollisionContract }
                : mode === 'extra-field'
                  ? { api_version: '2026-07-30.agent.v4', capability_contract: extraFieldContract }
                : mode === 'api-path'
                  ? { api_version: '2026-07-30.agent.v4', capability_contract: invalidPathContract }
                  : mode === 'api-dot-path'
                    ? { api_version: '2026-07-30.agent.v4', capability_contract: traversalPathContract }
                : mode === 'open-input'
                  ? { api_version: '2026-07-30.agent.v4', capability_contract: openInputContract }
          : mode === 'wrong-hash'
            ? { api_version: '2026-07-30.agent.v4', capability_contract: wrongHashContract }
          : mode === 'incomplete'
            ? { api_version: '2026-07-30.agent.v4', capability_contract: incompleteContract }
          : mode === 'malformed'
            ? { api_version: '2026-07-30.agent.v4', capability_contract: { ...contract, contractHash: 'not-a-hash', capabilities: contract.capabilities.slice(0, 1) } }
            : mode === 'current-missing'
              ? { api_version: '2026-07-30.agent.v4' }
              : mode === 'unknown-envelope'
                ? { api_version: 'future.agent.v99' }
                : mode === 'primitive'
                  ? 'not-a-schema-envelope'
                  : { api_version: '2026-06-10.agent.v2' };
    response.end(JSON.stringify(body));
    return;
  }
  if (request.url === '/api/agent/capabilities/effective') {
    discoveryCalls.push({
      path: request.url,
      authorization: request.headers.authorization,
      workspaceId: request.headers['x-workspace-id'] as string | undefined,
    });
    if (mode === 'legacy') {
      response.writeHead(404, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    if (mode === 'effective-missing') {
      response.writeHead(404, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    if (mode === 'unauthorized') {
      response.writeHead(401, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'invalid agent key' }));
      return;
    }
    if (mode === 'forbidden') {
      response.writeHead(403, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'key scope denied' }));
      return;
    }
    let authority = mode === 'read' || mode === 'expression-check-only'
      ? effectiveAuthority('read', mode === 'expression-check-only' ? checkerConstraint : null)
      : mode === 'write'
        ? effectiveAuthority('write')
        : mode === 'narrowed'
          ? effectiveAuthority('write', customConstraint)
          : mode === 'alias-narrowed'
            ? effectiveAuthority('write', customConstraint, [
              FORGE_CAPABILITIES.find(capability => capability.id === 'schema.domains.list')!,
              FORGE_CAPABILITIES.find(capability => capability.id === 'schema.element.explain')!,
              aliasNarrowedValidationV1,
            ])
            : mode === 'v2'
              ? effectiveAuthority('write', customConstraint, [validationV2])
              : mode === 'effective-expanded'
                ? effectiveAuthority('deploy', null, [
                  ...(effectiveAuthority('deploy').capability_contract as ReturnType<typeof buildForgeCapabilityContract>).capabilities,
                  effectiveOrphanCapability,
                ])
              : mode === 'effective-malformed'
                ? { api_version: EFFECTIVE_API_VERSION, actor: {} }
                : effectiveAuthority('deploy');
    const navigation = AUTHORED_NAVIGATION_FIXTURES.find(fixture => mode === fixture.allowed || mode === fixture.readOnly);
    if (navigation) {
      authority = effectiveAuthority('read', {
        capabilityIdentities: [navigation.id + '@1'],
        allowedEffects: mode === navigation.allowed ? ['read', 'analyze'] : ['read'],
      });
    }
    if (mode === 'authority-wrong-hash') authority = { ...authority, authority_hash: '0'.repeat(64) };
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(authority));
    return;
  }
  if (request.method === 'GET' && request.url?.startsWith('/api/agent/lang/hover?')) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      domain: 'md', tag: 'cue', known: true, summary: 'fixture', requiredAttrs: [], attrCount: 0,
    }));
    return;
  }
  if (request.method === 'GET' && request.url?.startsWith('/api/agent/lang/attrs?')) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ attrs: [] }));
    return;
  }
  if (request.method === 'POST' && ['/api/agent/project/validate', '/api/agent/project/validate/check'].includes(request.url || '')) {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      routeCalls.push({ method: request.method || '', path: request.url || '', body });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(endpointMode === 'empty-json'
        ? {}
        : { ok: true, summary: {}, flat: [], capsules: [], source: { loaded: [] } }));
    });
    return;
  }
  if (request.method === 'POST' && request.url === '/api/agent/expressions/check') {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      routeCalls.push({ method: request.method || '', path: request.url || '', body });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        ok: false, legal: false, expression: body.expression,
        problems: Array.from({ length: 51 }, () => ({ code: 'expression-format-specifier', severity: 'error' })),
      }));
    });
    return;
  }
  if (request.method === 'POST' && request.url === '/api/agent/expressions/inspect') {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      routeCalls.push({ method: request.method || '', path: request.url || '', body });
      if (request.headers.authorization !== `Bearer ${MCP_KEY}` || request.headers['x-workspace-id'] !== MCP_WORKSPACE_ID) {
        response.writeHead(403);
        response.end();
        return;
      }
      const result = endpointMode === 'inspect-unavailable'
        ? { expression: EXPRESSION_INSPECTION_RESOLVED.expression, status: 'unavailable', steps: [] }
        : endpointMode === 'inspect-invalid-span'
          ? { ...EXPRESSION_INSPECTION_RESOLVED, steps: [{ ...EXPRESSION_INSPECTION_RESOLVED.steps[0], end: 7 }] }
          : EXPRESSION_INSPECTION_BAD_RESULTS[endpointMode as keyof typeof EXPRESSION_INSPECTION_BAD_RESULTS]
            ?? EXPRESSION_INSPECTION_RESOLVED;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(result));
    });
    return;
  }
  if (request.method === 'POST' && request.url === '/api/agent/text/lookup') {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      routeCalls.push({ method: request.method || '', path: request.url || '', body });
      if (request.headers.authorization !== `Bearer ${MCP_KEY}` || request.headers['x-workspace-id'] !== MCP_WORKSPACE_ID) {
        response.writeHead(403);
        response.end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(endpointMode === 'missing-fields' ? body : TEXT_FOUND));
    });
    return;
  }
  if (request.url === AUTHORED_NAVIGATION_REDIRECT_SINK) {
    routeCalls.push({ method: request.method || '', path: request.url, body: null });
    response.writeHead(404);
    response.end();
    return;
  }
  const navigation = AUTHORED_NAVIGATION_FIXTURES.find(fixture => request.url === fixture.route);
  if (request.method === 'POST' && navigation) {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw) as typeof MD_NAVIGATION_ARGS;
      routeCalls.push({ method: 'POST', path: navigation.route, body });
      if (request.headers.authorization !== 'Bearer ' + MCP_KEY
        || request.headers['x-workspace-id'] !== MCP_WORKSPACE_ID || authoredNavigationHttp === 'denied') {
        response.writeHead(403, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: AUTHORED_NAVIGATION_SECRET }));
        return;
      }
      if (authoredNavigationHttp === 'redirect') {
        response.writeHead(307, { Location: AUTHORED_NAVIGATION_REDIRECT_SINK });
        response.end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(authoredNavigationReply(authoredNavigationEvidence(navigation, body), navigation)));
    });
    return;
  }
  if (request.method === 'POST' && request.url === '/api/agent/project/xml-references') {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      routeCalls.push({ method: request.method || '', path: request.url || '', body });
      const result: any = xmlReferenceFixture();
      if (endpointMode === 'missing-fields') delete result.coverage;
      if (endpointMode === 'xml-wrong-schema') result.schemaVersion = 'forge.xml-reference-map.v2';
      if (endpointMode === 'xml-wrong-workspace') result.context.workspaceId = 'ws_222222222222222222222222';
      if (endpointMode === 'xml-invalid-status') result.edges[0].status = 'probably-resolved';
      if (endpointMode === 'xml-invalid-location') result.edges[0].location.path = '../outside.xml';
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(result));
    });
    return;
  }
  if (request.method === 'GET' && request.url === '/api/agent/performance') {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    const result: any = performanceReportFixture();
    if (endpointMode === 'performance-missing-metric') delete result.backend.resources.at(-1).rssBytes;
    if (endpointMode === 'performance-foreign-producer') result.backend.producer.component = 'extension-host';
    if (endpointMode === 'performance-invalid-coverage') result.coverage.native = 'complete';
    if (endpointMode === 'performance-missing-overhead-cost') delete result.backend.selfOverhead.recordMs;
    if (endpointMode === 'performance-invalid-overhead-scope') result.backend.selfOverhead.snapshotScope = 'all-tracker-work';
    if (endpointMode === 'performance-missing-cleanup-status') delete result.control.collectionCleanupUnconfirmed;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(result));
    return;
  }
  if (request.method === 'POST' && ['/api/agent/performance/collection', '/api/agent/performance/profile'].includes(request.url || '')) {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      routeCalls.push({ method: request.method || '', path: request.url || '', body });
      const conflict = endpointMode === 'performance-http-conflict';
      const cooldown = endpointMode === 'performance-http-cooldown';
      const cleanup = endpointMode === 'performance-http-cleanup';
      const mismatch = endpointMode === 'performance-http-status-mismatch';
      const malformed = endpointMode === 'performance-http-invalid-failure';
      response.writeHead(conflict || cleanup || mismatch || malformed ? 409 : cooldown ? 429 : 200, { 'Content-Type': 'application/json' });
      if (conflict || cooldown || cleanup || mismatch || malformed) {
        const collection = request.url === '/api/agent/performance/collection';
        response.end(JSON.stringify({ ok: false, ...(!malformed ? { error: 'Bounded capture refused.' } : {}),
          code: cleanup ? 'PROFILE_CLEANUP_UNCONFIRMED' : cooldown || mismatch ? 'PROFILE_RATE_LIMITED' : collection ? 'PERFORMANCE_COLLECTION_BUSY' : 'PROFILE_BUSY' }));
        return;
      }
      if (request.url === '/api/agent/performance/collection') {
        response.end(JSON.stringify({ ok: true, control: performanceControlFixture(), backend: performanceSnapshotFixture() }));
        return;
      }
      if (['performance-profile-disabled', 'performance-profile-busy', 'performance-profile-cooldown'].includes(endpointMode)) {
        response.end(JSON.stringify({ ok: false, code: endpointMode === 'performance-profile-disabled' ? 'PROFILE_DISABLED' : endpointMode === 'performance-profile-busy' ? 'PROFILE_BUSY' : 'PROFILE_RATE_LIMITED', error: 'Bounded profile unavailable.' }));
        return;
      }
      const result: any = performanceProfileFixture();
      result.rawProfile = { privatePath: runtimeHostileHome };
      if (endpointMode === 'performance-private-module') result.functions[0].module = runtimeHostileHome;
      response.end(JSON.stringify(result));
    });
    return;
  }
  if (request.method === 'GET' && request.url?.startsWith('/api/agent/lang/element-explain?')) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(endpointMode === 'missing-fields'
      ? { domain: 'md', tag: 'cue', known: true, attrs: [] }
      : { domain: 'md', tag: 'cue', known: true, requiredAttrs: [], attrCount: 0, attrs: [] }));
    return;
  }
  if (request.method === 'GET' && request.url === '/api/agent/readiness') {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': endpointMode === 'invalid-json' ? 'text/plain' : 'application/json' });
    response.end(endpointMode === 'invalid-json' ? 'not-json' : JSON.stringify({
      workspaceId: 'fixture', workspace: 'Fixture workspace', modId: 'fixture', stages: [], note: 'fixture',
    }));
    return;
  }
  if (request.method === 'GET' && request.url?.startsWith('/api/agent/runtime-debugger')) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    const hostileHome = runtimeHostileHome;
    const longRuntimeText = 'L'.repeat(1_000);
    response.end(JSON.stringify({
      schemaVersion: 1,
      authority: {
        workspaceId: MCP_WORKSPACE_ID,
        displayName: 'MCP runtime fixture',
        contentId: 'x4_runtime_fixture',
        sourceFolder: hostileHome,
        deployedFolder: 'x4_runtime_fixture',
      },
      identity: {
        workspaceId: MCP_WORKSPACE_ID,
        contentIds: ['x4_runtime_fixture'],
        deployedFolders: ['x4_runtime_fixture'],
        sourceFolders: [hostileHome],
        ownedFileCount: 12,
        inventoryComplete: true,
        inventoryOtherExtensionCount: 2,
        inventoryScannedAt: '2030-01-01T00:00:00.000Z',
      },
      session: {
        state: 'historical',
        sessionId: 'segment_fixture',
        logPath: hostileHome,
        generation: 3,
        firstLine: 1,
        lastLine: 90,
        newlyReadBytes: 1024,
        observedAt: '2030-01-01T00:00:00.000Z',
        detail: longRuntimeText,
      },
      incidents: Array.from({ length: 20 }, (_, index) => ({
        key: `incident-${index}`,
        count: index === 0 ? Number.MAX_SAFE_INTEGER : index + 1,
        firstLine: index + 1,
        lastLine: index + 2,
        classification: 'engine_fault',
        severity: 'error',
        isEngineFailure: true,
        raw: 'WHOLE LOG MUST NOT LEAK',
        lines: ['WHOLE LOG MUST NOT LEAK'],
        samples: [{ text: 'WHOLE LOG MUST NOT LEAK' }],
        attribution: {
          disposition: index === 1 ? 'ambiguous' : 'confirmed_active',
          confidence: 0.8,
          reason: 'Fixture attribution',
          evidence: [{ label: 'fixture', value: 'active extension', strength: 'exact', rank: 1 }],
        },
        evidence: Array.from({ length: 10 }, (_, evidenceIndex) => `bounded runtime evidence ${evidenceIndex}`),
        explanation: {
          cause: 'Deterministic fixture cause',
          impact: 'Fixture impact',
          nextAction: 'Inspect the addressed source',
          summary: longRuntimeText,
          evidenceLabel: 'fixture evidence',
        },
        mapping: {
          kind: index === 0 ? 'node' : 'file_line',
          file: hostileHome,
          line: 41,
          nodeId: index === 0 ? 'cue_fixture' : undefined,
          nodeLabel: index === 0 ? 'Fixture cue' : undefined,
          reason: longRuntimeText,
        },
      })),
      coverage: {
        target: 0.99,
        met: false,
        candidates: Number.MAX_SAFE_INTEGER,
        recognized: 18,
        explicitUnknown: 1,
        silentlyDropped: 1,
        recognizedOrExplicitUnknown: Number.MAX_SAFE_INTEGER,
        recognizedOrExplicitUnknownRatio: 0.95,
        dispositionCounts: { confirmed_active: Number.MAX_SAFE_INTEGER, ambiguous: 1, excluded_other_mod: 1, unknown: 0 },
        dispositionSum: Number.MAX_SAFE_INTEGER,
      },
      expectedSteps: Array.from({ length: 20 }, (_, index) => ({
        id: `step-${index}`,
        label: `Expected step ${index}`,
        truth: index === 0 ? 'observed' : 'missing',
        observed: index === 0,
        success: index === 0,
        evidence: index === 0
          ? Array.from({ length: 10 }, (_, evidenceIndex) => `observed fixture marker ${evidenceIndex}`)
          : [],
      })),
      hiddenOtherModCount: Number.MAX_SAFE_INTEGER,
      ambiguousCount: Number.MAX_SAFE_INTEGER,
      hiddenOtherModSummary: longRuntimeText,
      ...(endpointMode === 'missing-fields' ? {} : {
        verdict: {
          state: 'stale',
          detail: 'Historical evidence is not current proof.',
          errorCount: 8,
          currentSession: false,
          positiveExecutionEvidence: false,
          coverageMet: false,
          unresolvedBlocker: true,
        },
      }),
    }));
    return;
  }
  if (request.method === 'GET' && request.url === '/api/agent/workspace') {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      workspaceId: 'ws_fixture',
      workspace: { name: 'Fixture workspace', nodes: [{ id: 'cue_fixture', xmlTag: 'cue', label: 'Fixture cue' }], links: [] },
      version: 7,
      workspaceHash: 'a'.repeat(64),
      ...(endpointMode === 'missing-workspace-snapshot' ? {} : { snapshotHash: 'b'.repeat(64) }),
      lastUpdated: '2030-01-01T00:00:00.000Z',
      origin: 'mcp-selftest',
    }));
    return;
  }
  if (request.method === 'POST' && request.url === '/api/agent/compile') {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      success: endpointMode !== 'compile-invalid',
      modId: 'compile_fixture', file_count: 1, files: { 'ui/test.lua': 'preview' },
      diagnostics: [{ severity: 'warning', message: 'retain me' }],
      validation: endpointMode === 'compile-missing-ok' ? {} : { ok: endpointMode === 'normal', summary: {} },
    }));
    return;
  }
  if (request.method === 'GET' && request.url?.startsWith('/api/agent/history?')) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      ok: true, workspaceId: MCP_WORKSPACE_ID, rows: [{ id: 'row_1', kind: 'deploy', title: 'Deployed fixture' }], total: 1, ledgerFailures: 0,
    }));
    return;
  }
  if (request.method === 'GET' && request.url?.startsWith('/api/agent/compile/result?')) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      modId: 'compile_fixture', success: true, diagnostics: [], validation: { ok: true, summary: {} },
    }));
    return;
  }
  if (request.method === 'GET' && request.url?.startsWith('/api/agent/validation/last?')) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      ok: true, modId: 'compile_fixture', canonicalSurface: 'POST /api/agent/deploy-verify',
      status: 'available', receipt: { verdict: 'pass', deployAllowed: true }, freshness: { status: 'current', current: true },
      banner: 'PASS for source', sourceValidation: null,
    }));
    return;
  }
  if (request.method === 'GET' && request.url?.startsWith('/api/agent/proof?')) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      ok: true, workspaceId: MCP_WORKSPACE_ID, workspace: 'Fixture workspace', markdown: '# Proof of state — Fixture workspace',
    }));
    return;
  }
  if (request.method === 'GET' && request.url?.startsWith('/api/agent/project/brief?')) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      input: { modId: 'compile_fixture', files: ['content.xml'], generatedFiles: [], domainsPresent: [], cueNames: [], mcpTools: EXPECTED_TOOLS },
      agentsMd: '# Agent instructions', notesMd: '# X4 modding grounding notes',
    }));
    return;
  }
  if (request.method === 'GET' && request.url?.startsWith('/api/agent/reference/status?')) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      available: true, generatedAt: '2030-01-01T00:00:00.000Z', manifestGeneration: 'gen_fixture',
      sourceFiles: 42, counts: { factions: 12, wares: 500 }, manifest: { state: 'ready' },
    }));
    return;
  }
  if (request.method === 'GET' && request.url?.startsWith('/api/agent/reference/suggest?')) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      generation: 'gen_fixture', kind: 'ware', query: 'energy', intent: 'reference',
      items: [{ id: 'energycells', label: 'Energy Cells' }],
    }));
    return;
  }
  if (request.method === 'GET' && request.url?.startsWith('/api/agent/reference/effective-file?')) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      relativePath: 'libraries/factions.xml', available: true, complete: true,
      content: 'X'.repeat(300_000), sources: [{ origin: 'base' }], findings: [],
    }));
    return;
  }
  if (request.method === 'GET' && request.url?.startsWith('/api/agent/object-index?')) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      generatedAt: '2030-01-01T00:00:00.000Z', roots: [runtimeHostileHome],
      scannedFiles: 10, skippedFiles: 0, truncated: false, counts: { ware: 210 },
      items: Array.from({ length: 210 }, (_, idx) => ({ id: `ware_${idx}`, name: `Ware ${idx}`, kind: 'ware', sourceFile: 'libraries/wares.xml' })),
    }));
    return;
  }
  if (request.method === 'POST' && request.url === '/api/agent/reference/simulate-diff') {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      routeCalls.push({ method: request.method || '', path: request.url || '', body });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        path: body.path, base: { complete: true }, ok: true, content: 'M'.repeat(300_000),
        operations: [{ index: 0, type: 'add', sel: '/factions', matches: 1, applied: true }], findings: [],
      }));
    });
    return;
  }
  if (request.method === 'POST' && request.url === '/api/agent/log-diagnose') {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      routeCalls.push({ method: request.method || '', path: request.url || '', body });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        modIds: [body.modId], diagnosis: { hypotheses: [{ code: 'raw_engine_id_in_player_text' }] },
        rawEngineIdLeaks: [{ id: 'loanshark', domain: 'faction', phrase: 'for loanshark' }],
      }));
    });
    return;
  }
  if (request.method === 'POST' && request.url === '/api/agent/suggest/expression') {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      routeCalls.push({ method: request.method || '', path: request.url || '', body });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        available: true, total: 2, truncated: false,
        suggestions: [{ insert: 'owner', label: 'owner', source: 'datatype', resultType: 'faction' }],
      }));
    });
    return;
  }
  if (request.method === 'GET' && request.url === '/api/agent/extensions/dependency-graph') {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      success: true,
      nodes: [{ folder: 'compile_fixture', id: 'compile_fixture', enabled: true, resolvedDeps: [], missingRequired: [], missingOptional: [], dependents: [] }],
      loadOrder: ['compile_fixture'], cycles: [], issues: [],
      counts: { mods: 1, missingRequired: 0, missingOptional: 0, cycles: 0 },
    }));
    return;
  }
  if (request.method === 'GET' && request.url?.startsWith('/api/agent/override-map?')) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      success: true, targetFile: 'libraries/jobs.xml', resolution: 'base',
      loadOrder: ['mod_a', 'mod_b'], entries: [{ node: '/jobs/job[@id="x"]', kind: 'element', contested: true, merged: false, winner: 'mod_b', claims: [] }],
      counts: { contested: 1, merged: 0, single: 0 },
    }));
    return;
  }
  if (request.method === 'GET' && request.url?.startsWith('/api/agent/patch-targets?')) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      success: true, total: 1, items: [{ id: 'libraries/wares.xml', name: '' }],
    }));
    return;
  }
  if (request.method === 'POST' && request.url === '/api/agent/xpath-synth') {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      routeCalls.push({ method: request.method || '', path: request.url || '', body });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        success: true, targetFile: body.targetFile ?? null, sourceSignature: body.sourceSignature ?? null,
        diffXml: 'D'.repeat(300_000),
        ops: Array.from({ length: 205 }, (_, idx) => ({ type: 'replace', sel: `/wares/ware[${idx + 1}]/@transport` })),
        warnings: [],
      }));
    });
    return;
  }
  if (request.method === 'GET' && request.url?.startsWith('/api/agent/galaxy-map?')) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      success: true,
      counts: { clusters: 1, sectors: 1, placedClusters: 1 },
      bounds: { minX: 0, maxX: 1000, minZ: 0, maxZ: 1000 },
      clusters: [{ macro: 'Cluster_01_macro', pos: { x: 0, y: 0, z: 0 }, sectors: [] }],
      sectors: [{ macro: 'Cluster_01_Sector001_macro', cluster: 'Cluster_01_macro', pos: { x: 0, y: 0, z: 0 } }],
    }));
    return;
  }
  if (request.method === 'GET' && request.url === '/api/agent/lease') {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      ok: true,
      success: true,
      driverLease: { held: false, heldByCaller: false, driver: null, leaseId: null, remainingMs: 0 },
    }));
    return;
  }
  if (request.method === 'POST' && request.url === '/api/agent/lease') {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      routeCalls.push({ method: request.method || '', path: request.url || '', body });
      if (body.driver === 'conflict-fixture') {
        response.writeHead(409, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({
          ok: false,
          success: false,
          code: 'DRIVER_LEASE_HELD',
          error: 'Forge is currently in use by studio-ui.',
          driverLease: { held: true, heldByCaller: false, driver: 'studio-ui', leaseId: 'dl_111111111111111111111111', remainingMs: 240000 },
        }));
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        ok: true,
        success: true,
        action: body.action,
        acquired: body.action === 'acquire',
        driverLease: {
          held: body.action !== 'release',
          heldByCaller: body.action !== 'release',
          driver: body.driver || 'agent-mcp',
          leaseId: body.action !== 'release' ? 'dl_222222222222222222222222' : null,
          remainingMs: body.action !== 'release' ? (body.ttlMs || 300000) : 0,
        },
      }));
    });
    return;
  }
  if (request.method === 'GET' && (request.url === '/api/agent/patterns' || request.url?.startsWith('/api/agent/patterns?'))) {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      ok: true,
      count: 1,
      patterns: [{ id: 'kill_capture_group', domain: 'md', title: 'Kill capture', intentSignature: 'md.group.kill_listener', status: 'canonical', version: 1 }],
    }));
    return;
  }
  if (request.method === 'GET' && request.url === '/api/agent/patterns/export') {
    routeCalls.push({ method: request.method, path: request.url, body: null });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      schemaVersion: 'x4forge.pattern-library.v1',
      exportedAt: '2026-11-28T00:00:00.000Z',
      patterns: [{ id: 'kill_capture_group', domain: 'md', status: 'canonical', version: 1 }],
      revisions: [],
      receipts: [],
      metrics: [],
    }));
    return;
  }
  if (request.method === 'POST' && request.url === '/api/agent/patterns/record') {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      routeCalls.push({ method: request.method || '', path: request.url || '', body });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        ok: true,
        version: 1,
        pattern: { id: body.id, domain: body.domain, title: body.title, status: body.staticClean ? 'verified_static' : 'draft', version: 1 },
        portability: { portable: true, violations: [] },
        revision: { revisionId: 'rev_fixture_1', patternId: body.id },
      }));
    });
    return;
  }
  if (request.method === 'POST' && request.url === '/api/agent/patterns/receipt') {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      routeCalls.push({ method: request.method || '', path: request.url || '', body });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        ok: true,
        pattern: { id: body.patternId, status: 'canonical' },
        receipt: { receiptId: 'rcpt_fixture_1', patternId: body.patternId },
        portability: { portable: true, violations: [] },
        promotedFrom: 'verified_static',
        promotedTo: 'canonical',
        supersededPatternIds: [],
        promotionBlockedReasons: [],
      }));
    });
    return;
  }
  if (request.method === 'POST' && request.url === '/api/agent/patterns/revert') {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      routeCalls.push({ method: request.method || '', path: request.url || '', body });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        ok: true,
        pattern: { id: body.patternId, status: 'verified_static' },
        restoredIncumbentIds: [],
        revision: { revisionId: 'rev_fixture_revert', patternId: body.patternId },
      }));
    });
    return;
  }
  if (request.method === 'POST' && request.url === '/api/agent/patterns/sync') {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      routeCalls.push({ method: request.method || '', path: request.url || '', body });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        ok: true,
        mergedPatterns: 0,
        skippedPatterns: Array.isArray(body.patterns) ? body.patterns.length : 0,
        insertedRevisions: 0,
        insertedReceipts: 0,
        insertedMetrics: 0,
      }));
    });
    return;
  }
  response.writeHead(404, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ error: 'not found' }));
});

async function runLegacyMcpCapabilitySelftest(): Promise<void> {
const port = await listen(server);
const baseUrl = `http://127.0.0.1:${port}`;
try {
  mode = 'narrowed';
  await withMcp(baseUrl, async client => {
    assert.deepEqual((await toolsFor(client)).map(tool => tool.name), CUSTOM_TOOLS,
      'mixed-discovery control must first accept the exact narrowed live inventory');
    let schemaBarrier: DiscoveryFixtureBarrier | undefined;
    let effectiveBarrier: DiscoveryFixtureBarrier | undefined;
    let mixedTools: Promise<any[]> | undefined;
    try {
      schemaBarrier = armDiscoveryFixtureBarrier('/api/agent/schema');
      await schemaBarrier.arrived();
      mode = 'legacy';
      mixedTools = toolsFor(client);
      void mixedTools.catch(() => {});
      const joined = await client.request('ping');
      assert.equal(joined.error, undefined, 'mixed-discovery waiter must enter before schema release');
      const schemaCallsBeforeRelease = discoveryCalls.filter(call => call.path === '/api/agent/schema').length;
      effectiveBarrier = schemaBarrier.release('/api/agent/capabilities/effective');
      assert.ok(effectiveBarrier, 'mixed-discovery control must own its next effective-response barrier');
      assert.deepEqual({
        sameNext: schemaBarrier.release('/api/agent/capabilities/effective') === effectiveBarrier,
        schemaCalls: discoveryCalls.filter(call => call.path === '/api/agent/schema').length,
      }, { sameNext: true, schemaCalls: schemaCallsBeforeRelease + 1 },
      'repeated schema release must retain its exact owned next barrier without invoking the handler twice');
      assert.throws(() => schemaBarrier!.release('/api/agent/schema'), /cannot change its next barrier after release/,
        'a released schema barrier must refuse a different next path');
      await effectiveBarrier.arrived();
      mode = 'hung';
      effectiveBarrier.release();
      assert.deepEqual(await mixedTools, [],
        'reviewed legacy schema followed by successful current effective authority must fail closed');
      routeCalls.length = 0;
      const denied = await client.request('tools/call', { name: 'validate_mod', arguments: { fromPath: 'fixture' } });
      assert.equal(denied.error?.code, -32602,
        'mixed legacy/current discovery must keep direct calls blocked after the following schema timeout');
      assert.deepEqual(routeCalls, [], 'mixed-discovery blocked call must not reach the project route');
      console.log('MCP discovery causal control PASS: legacy-schema/current-effective=invalid; inventory=0; direct-call=blocked.');
    } finally {
      effectiveBarrier?.dispose();
      schemaBarrier?.dispose();
      await mixedTools?.catch(() => {});
    }
  });

  mode = 'read';
  await withMcp(baseUrl, async client => {
    const tools = await toolsFor(client);
    assert.deepEqual(tools.map(tool => tool.name), READ_TOOLS,
      'read key effective discovery must expose exactly the declared read tools');
    const lookup = tools.find(tool => tool.name === 'lookup_text');
    assert.equal(lookup?._meta?.['x4forge/capabilityId'], 'text.lookup');
    assert.equal(lookup?._meta?.['x4forge/capabilityVersion'], 1);
    routeCalls.length = 0;
    const reply = await client.request('tools/call', { name: 'lookup_text', arguments: TEXT_LOOKUP });
    assert.equal(reply.error, undefined, reply.error?.message);
    assert.equal(reply.result?.isError, undefined);
    assert.deepEqual(JSON.parse(String(reply.result?.content?.[0]?.text || '{}')), TEXT_FOUND,
      'lookup must preserve the exact language, source and literal whitespace');
    assert.deepEqual(routeCalls, [{ method: 'POST', path: '/api/agent/text/lookup', body: TEXT_LOOKUP }]);

    endpointMode = 'missing-fields';
    const missingStatus = await client.request('tools/call', { name: 'lookup_text', arguments: TEXT_LOOKUP });
    assert.equal(missingStatus.result?.isError, true, 'lookup must reject a successful HTTP response without a lookup status');
    endpointMode = 'normal';

    const inspection = tools.find(tool => tool.name === 'inspect_expression');
    assert.equal(inspection?._meta?.['x4forge/capabilityId'], 'expression.inspect');
    assert.equal(inspection?._meta?.['x4forge/capabilityVersion'], 1);
    routeCalls.length = 0;
    const inspected = await client.request('tools/call', { name: 'inspect_expression', arguments: EXPRESSION_INSPECTION_INPUT });
    assert.equal(inspected.error, undefined, inspected.error?.message);
    assert.equal(inspected.result?.isError, undefined);
    assert.deepEqual(JSON.parse(String(inspected.result?.content?.[0]?.text || '{}')), EXPRESSION_INSPECTION_RESOLVED);
    assert.deepEqual(routeCalls, [{ method: 'POST', path: '/api/agent/expressions/inspect', body: EXPRESSION_INSPECTION_INPUT }]);

    endpointMode = 'inspect-unavailable';
    const unavailable = await client.request('tools/call', { name: 'inspect_expression', arguments: EXPRESSION_INSPECTION_INPUT });
    assert.equal(unavailable.result?.isError, undefined, 'missing script properties is a completed evidence read');
    assert.deepEqual(JSON.parse(String(unavailable.result?.content?.[0]?.text || '{}')), {
      expression: EXPRESSION_INSPECTION_RESOLVED.expression, status: 'unavailable', steps: [],
    });
    endpointMode = 'inspect-invalid-span';
    const invalidSpan = await client.request('tools/call', { name: 'inspect_expression', arguments: EXPRESSION_INSPECTION_INPUT });
    assert.equal(invalidSpan.result?.isError, true, 'step spans must point to the exact normalized expression text');
    for (const malformed of Object.keys(EXPRESSION_INSPECTION_BAD_RESULTS) as Array<keyof typeof EXPRESSION_INSPECTION_BAD_RESULTS>) {
      endpointMode = malformed;
      const inspection = await client.request('tools/call', { name: 'inspect_expression', arguments: EXPRESSION_INSPECTION_INPUT });
      assert.equal(inspection.result?.isError, true, 'inspect output guard must reject ' + malformed);
    }
    endpointMode = 'normal';

    routeCalls.length = 0;
    const patSearch = await client.request('tools/call', { name: 'search_pattern_library', arguments: { domain: 'md', includeSuperseded: false } });
    assert.equal(patSearch.error, undefined);
    assert.equal(JSON.parse(String(patSearch.result?.content?.[0]?.text || '{}')).count, 1);
    const patExport = await client.request('tools/call', { name: 'export_pattern_library', arguments: {} });
    assert.equal(patExport.error, undefined);
    assert.equal(JSON.parse(String(patExport.result?.content?.[0]?.text || '{}')).schemaVersion, 'x4forge.pattern-library.v1');
    const deniedWritePat = await client.request('tools/call', {
      name: 'record_pattern_candidate',
      arguments: { id: 'pat_x', domain: 'md', title: 'X', intentSignature: 'md.x', snippetBody: '<cue name="X"/>' },
    });
    assert.equal(deniedWritePat.error?.code, -32602, 'read key must not expose or execute write pattern tools');
    assert.deepEqual(routeCalls, [
      { method: 'GET', path: '/api/agent/patterns?domain=md&includeSuperseded=false', body: null },
      { method: 'GET', path: '/api/agent/patterns/export', body: null },
    ]);
  });

  mode = 'expression-check-only';
  await withMcp(baseUrl, async client => {
    assert.deepEqual((await toolsFor(client)).map(tool => tool.name), ['list_schema_domains', 'check_expression', 'explain_element']);
    routeCalls.length = 0;
    const inspected = await client.request('tools/call', { name: 'inspect_expression', arguments: EXPRESSION_INSPECTION_INPUT });
    assert.equal(inspected.error?.code, -32602, 'an exact expression.check@1 grant must not authorize inspection');
    const checked = await client.request('tools/call', { name: 'check_expression', arguments: { expression: '$x' } });
    assert.equal(checked.error, undefined, checked.error?.message);
    assert.equal(checked.result?.isError, undefined, 'the existing exact checker grant must remain usable');
    assert.deepEqual(routeCalls, [{ method: 'POST', path: '/api/agent/expressions/check', body: { expression: '$x' } }]);
  });

  mode = 'write';
  await withMcp(baseUrl, async client => {
    assert.deepEqual((await toolsFor(client)).map(tool => tool.name), WRITE_TOOLS,
      'write key effective discovery must expose exactly the declared write tools');
  });

  mode = 'live';
  await withMcp(baseUrl, async client => {
    for (const fixture of ['normal', 'compile-invalid', 'compile-contradictory'] as const) {
      endpointMode = fixture;
      const reply = await client.request('tools/call', { name: 'compile_workspace', arguments: {} });
      const payload = JSON.parse(reply.result!.content![0].text!);
      const valid = fixture === 'normal';
      assert.equal(payload.success, valid, `${fixture}: validation controls the compile verdict`);
      assert.equal(Boolean(reply.result?.isError), !valid, `${fixture}: MCP must flag invalid output`);
      assert.equal(payload.validation.ok, valid);
      assert.equal(payload.generation.success, true);
      assert.deepEqual(payload.files, ['ui/test.lua']);
      assert.equal(payload.diagnostics[0].message, 'retain me');
      if (!valid) {
        assert.equal(payload.code, 'PROJECT_VALIDATION_FAILED');
        assert.deepEqual(payload.failedStages, ['validation']);
      }
    }
    endpointMode = 'compile-missing-ok';
    const missing = await client.request('tools/call', { name: 'compile_workspace', arguments: {} });
    assert.equal(missing.result?.isError, true, 'missing validation.ok must fail closed');
    endpointMode = 'normal';
  });
  for (const [label, auth] of [
    ['missing-key', { key: '' }],
    ['missing-workspace', { workspaceId: '' }],
  ] as const) {
    await withMcp(baseUrl, async client => {
      assert.deepEqual(await toolsFor(client), [], `${label} must advertise no tools before effective discovery`);
      const denied = await client.request('tools/call', { name: 'get_workspace', arguments: {} });
      assert.equal(denied.error?.code, -32602, `${label} must also block direct tools/call`);
    }, auth);
  }

  mode = 'live';
  discoveryCalls.length = 0;
  const expectedLiveContract = effectiveAuthority('deploy').capability_contract as ReturnType<typeof buildForgeCapabilityContract>;
  assert.ok(['performance.native.read', 'performance.native.collect', 'performance.native.stop'].every(id =>
    contract.capabilities.some(capability => capability.id === id)
      && !expectedLiveContract.capabilities.some(capability => capability.id === id)),
  'the legacy deploy fixture must exclude every canonical native capability without explicit grants');
  assert.notEqual(expectedLiveContract.contractHash, contract.contractHash,
    'the ungranted legacy actor must advertise its effective contract rather than the canonical catalog');
  await withMcp(baseUrl, async client => {
    const liveTools = await toolsFor(client);
    assert.deepEqual(liveTools.map(tool => tool.name), EXPECTED_TOOLS, 'live discovery changed the curated MCP inventory');
    assert.deepEqual(discoveryCalls.slice(0, 2).map(call => call.path), [
      '/api/agent/schema', '/api/agent/capabilities/effective',
    ], 'current MCP discovery must verify the canonical catalog before the actor-effective subset');
    assert.ok(discoveryCalls.slice(0, 2).every(call =>
      call.authorization === `Bearer ${MCP_KEY}` && call.workspaceId === MCP_WORKSPACE_ID),
    'canonical and effective discovery must carry the configured bearer key and workspace authority');
    assert.ok(!JSON.stringify(liveTools).includes(MCP_KEY) && !JSON.stringify(liveTools).includes('x4fk_'),
      'MCP inventory must never leak the plaintext key');
    for (const tool of liveTools) {
      assert.equal(tool._meta?.['x4forge/contractVersion'], 'forge.capability.v1');
      assert.equal(tool._meta?.['x4forge/contractHash'], expectedLiveContract.contractHash);
      assert.equal(tool._meta?.['x4forge/authorityVersion'], EFFECTIVE_API_VERSION);
      assert.match(String(tool._meta?.['x4forge/authorityHash'] || ''), /^[a-f0-9]{64}$/);
      assert.equal(typeof tool._meta?.['x4forge/capabilityId'], 'string');
      const capabilityId = String(tool._meta?.['x4forge/capabilityId'] || '');
      assert.equal(
        tool._meta?.['x4forge/capabilityVersion'],
        FORGE_CAPABILITIES.find(capability => capability.id === capabilityId)?.version,
      );
      assert.equal(tool.annotations, undefined, '2024-11-05 MCP must not emit annotations introduced in later revisions');
    }
    routeCalls.length = 0;
    const liveValidation = await client.request('tools/call', { name: 'validate_mod', arguments: { fromPath: 'fixture' } });
    assert.equal(liveValidation.error, undefined, liveValidation.error?.message);
    assert.equal((liveValidation.result as any)?.isError, undefined);
    const liveWorkspace = await client.request('tools/call', { name: 'get_workspace', arguments: {} });
    assert.equal(liveWorkspace.error, undefined, liveWorkspace.error?.message);
    assert.equal((liveWorkspace.result as any)?.isError, undefined);
    const liveWorkspaceSummary = JSON.parse(String(liveWorkspace.result?.content?.[0]?.text || '{}'));
    assert.deepEqual(liveWorkspaceSummary, {
      name: 'Fixture workspace',
      version: 7,
      workspaceHash: 'a'.repeat(64),
      snapshotHash: 'b'.repeat(64),
      nodes: 1,
      links: 0,
      nodeSummary: [{ id: 'cue_fixture', tag: 'cue', label: 'Fixture cue' }],
    }, 'get_workspace must return both identities and the bounded workspace summary');
    const liveExplanation = await client.request('tools/call', { name: 'explain_element', arguments: { tag: 'cue' } });
    assert.equal(liveExplanation.error, undefined, liveExplanation.error?.message);
    assert.equal((liveExplanation.result as any)?.isError, undefined);
    const liveReadiness = await client.request('tools/call', { name: 'readiness', arguments: {} });
    assert.equal(liveReadiness.error, undefined, liveReadiness.error?.message);
    assert.equal((liveReadiness.result as any)?.isError, undefined);
    const runtimeTool = liveTools.find(tool => tool.name === 'runtime_debugger');
    assert.ok(runtimeTool, 'runtime debugger must be present in a live effective contract');
    assert.equal(runtimeTool._meta?.['x4forge/capabilityId'], 'runtime.debug.read');
    assert.equal(runtimeTool._meta?.['x4forge/capabilityVersion'], 1);
    assert.equal(runtimeTool.inputSchema?.properties?.expect?.maxLength, RUNTIME_EXPECT_MAX_LENGTH);
    assert.equal(runtimeTool.inputSchema?.properties?.logPath, undefined,
      'runtime debugger must not accept a log path');
    assert.equal(runtimeTool.inputSchema?.properties?.modId, undefined,
      'runtime debugger must remain addressed by workspace authority, not modId');
    const liveRuntime = await client.request('tools/call', {
      name: 'runtime_debugger', arguments: { expect: 'cue_fixture,marker_fixture' },
    });
    assert.equal(liveRuntime.error, undefined, liveRuntime.error?.message);
    assert.equal((liveRuntime.result as any)?.isError, undefined);
    const runtimeSummary = JSON.parse(String(liveRuntime.result?.content?.[0]?.text || '{}'));
    assert.equal(runtimeSummary.schemaVersion, 1);
    assert.deepEqual(runtimeSummary.authority, {
      workspaceId: MCP_WORKSPACE_ID,
      displayName: 'MCP runtime fixture',
      contentId: 'x4_runtime_fixture',
    });
    assert.deepEqual(runtimeSummary.identity, {
      workspaceId: MCP_WORKSPACE_ID,
      contentIds: ['x4_runtime_fixture'],
      deployedFolders: ['x4_runtime_fixture'],
      ownedFileCount: 12,
      inventoryComplete: true,
      inventoryOtherExtensionCount: 2,
      inventoryScannedAt: '2030-01-01T00:00:00.000Z',
    });
    assert.equal(runtimeSummary.session.state, 'historical');
    assert.equal(runtimeSummary.session.detail.length, 360);
    assert.equal(runtimeSummary.verdict.state, 'stale');
    assert.equal(runtimeSummary.verdict.currentSession, false);
    assert.equal(runtimeSummary.verdict.unresolvedBlocker, true);
    assert.equal(runtimeSummary.expectedSteps.length, 16, 'expected steps must be capped');
    assert.equal(runtimeSummary.expectedSteps[0].evidence.length, 5, 'expected-step evidence must be capped');
    assert.equal(runtimeSummary.incidents.length, 8, 'incidents must be capped');
    assert.equal(runtimeSummary.incidents[0].count, RUNTIME_MAX_COUNT, 'incident counts must be capped');
    assert.equal(runtimeSummary.incidents[0].evidence.length, 5, 'incident evidence must be capped');
    assert.equal(runtimeSummary.incidents[0].navigationEvidence.kind, 'md_node',
      'confirmed node attribution must expose safe node navigation');
    assert.equal(runtimeSummary.incidents[0].navigationEvidence.nodeId, 'cue_fixture');
    assert.equal(runtimeSummary.incidents[1].navigationEvidence, undefined,
      'ambiguous attribution must never synthesize navigation');
    assert.equal(runtimeSummary.incidents[1].unresolved, true);
    assert.equal(runtimeSummary.incidents[2].navigationEvidence.kind, 'file_line',
      'confirmed file attribution must expose safe file navigation');
    assert.equal(runtimeSummary.coverage.candidates, RUNTIME_MAX_COUNT);
    assert.equal(runtimeSummary.coverage.recognizedOrExplicitUnknown, RUNTIME_MAX_COUNT);
    assert.equal(runtimeSummary.coverage.dispositionCounts.confirmed_active, RUNTIME_MAX_COUNT);
    assert.equal(runtimeSummary.coverage.dispositionSum, RUNTIME_MAX_COUNT);
    assert.equal(runtimeSummary.hiddenOtherModCount, RUNTIME_MAX_COUNT);
    assert.equal(runtimeSummary.ambiguousCount, RUNTIME_MAX_COUNT);
    assert.equal(runtimeSummary.hiddenOtherModSummary.length, 360);
    const runtimeWire = JSON.stringify(runtimeSummary);
    assert.ok(runtimeWire.includes('%USERPROFILE%'), 'runtime projection must retain only redacted path evidence');
    assert.ok(!runtimeWire.includes(runtimeHostileHome), 'runtime projection must redact user-profile paths');
    for (const forbiddenField of ['logPath', 'sourceFolder', 'raw', 'lines', 'samples']) {
      assert.equal(runtimeWire.includes(`"${forbiddenField}"`), false,
        `runtime projection must exclude ${forbiddenField}`);
    }
    assert.equal(runtimeWire.includes('WHOLE LOG MUST NOT LEAK'), false,
      'runtime projection must exclude whole-log/raw fixture content');
    const expressionArguments = { expression: "'%d'.[1]", variableTypes: { $ship: 'ship' } };
    const expressionReply = await client.request('tools/call', { name: 'check_expression', arguments: expressionArguments });
    assert.equal(expressionReply.error, undefined);
    assert.equal((expressionReply.result as any)?.isError, undefined, 'illegal expression is a completed check');
    const expressionResult = JSON.parse(String(expressionReply.result?.content?.[0]?.text || '{}'));
    assert.equal(expressionResult.legal, false);
    assert.equal(expressionResult.problemCount, 51);
    assert.equal(expressionResult.problems.length, 50);
    assert.deepEqual(routeCalls.at(-1)?.body, expressionArguments);
    const historyReply = await client.request('tools/call', { name: 'list_action_history', arguments: { kind: 'deploy', limit: 10 } });
    assert.equal(historyReply.error, undefined);
    assert.equal(JSON.parse(String(historyReply.result?.content?.[0]?.text || '{}')).total, 1);
    const compileResultReply = await client.request('tools/call', { name: 'get_compile_result', arguments: { id: 'cvr_fixture_1' } });
    assert.equal(compileResultReply.error, undefined);
    assert.equal(JSON.parse(String(compileResultReply.result?.content?.[0]?.text || '{}')).modId, 'compile_fixture');
    const verdictReply = await client.request('tools/call', { name: 'get_last_validation_verdict', arguments: { modId: 'compile_fixture', checkSource: '1' } });
    assert.equal(verdictReply.error, undefined);
    assert.equal(JSON.parse(String(verdictReply.result?.content?.[0]?.text || '{}')).freshness?.status, 'current');
    const proofReply = await client.request('tools/call', { name: 'get_mod_proof', arguments: { fromPath: 'compile_fixture' } });
    assert.equal(proofReply.error, undefined);
    assert.match(String(JSON.parse(String(proofReply.result?.content?.[0]?.text || '{}')).markdown || ''), /^# Proof of state/);
    const briefReply = await client.request('tools/call', { name: 'get_agent_brief', arguments: { fromPath: 'compile_fixture' } });
    assert.equal(briefReply.error, undefined);
    assert.match(String(JSON.parse(String(briefReply.result?.content?.[0]?.text || '{}')).agentsMd || ''), /^# Agent instructions/);
    const refStatusReply = await client.request('tools/call', { name: 'get_reference_status', arguments: { observe: '1' } });
    assert.equal(refStatusReply.error, undefined);
    assert.equal(JSON.parse(String(refStatusReply.result?.content?.[0]?.text || '{}')).available, true);
    const refSuggestReply = await client.request('tools/call', { name: 'search_reference_symbols', arguments: { kind: 'ware', q: 'energy', limit: 10 } });
    assert.equal(refSuggestReply.error, undefined);
    assert.equal(JSON.parse(String(refSuggestReply.result?.content?.[0]?.text || '{}')).items?.[0]?.id, 'energycells');
    const refFileReply = await client.request('tools/call', { name: 'read_reference_file', arguments: { path: 'libraries/factions.xml' } });
    assert.equal(refFileReply.error, undefined);
    const refFileResult = JSON.parse(String(refFileReply.result?.content?.[0]?.text || '{}'));
    assert.equal(refFileResult.content.length, 262144);
    assert.equal(refFileResult.contentTruncated, true);
    const objSearchReply = await client.request('tools/call', { name: 'search_x4_objects', arguments: { q: 'ware', kind: 'ware', limit: 150 } });
    assert.equal(objSearchReply.error, undefined);
    const objSearchResult = JSON.parse(String(objSearchReply.result?.content?.[0]?.text || '{}'));
    assert.equal(objSearchResult.roots, undefined);
    assert.equal(objSearchResult.items.length, 200);
    assert.equal(objSearchResult.truncated, true);
    assert.equal(JSON.stringify(objSearchResult).includes(runtimeHostileHome), false);
    const simDiffReply = await client.request('tools/call', { name: 'simulate_xml_diff', arguments: { path: 'libraries/factions.xml', content: '<diff/>' } });
    assert.equal(simDiffReply.error, undefined);
    const simDiffResult = JSON.parse(String(simDiffReply.result?.content?.[0]?.text || '{}'));
    assert.equal(simDiffResult.content.length, 262144);
    assert.equal(simDiffResult.contentTruncated, true);
    const logDiagReply = await client.request('tools/call', { name: 'diagnose_game_log', arguments: { modId: 'compile_fixture', tail: '[=ERROR=] sign for loanshark' } });
    assert.equal(logDiagReply.error, undefined);
    assert.equal(JSON.parse(String(logDiagReply.result?.content?.[0]?.text || '{}')).rawEngineIdLeaks?.[0]?.id, 'loanshark');
    const exprSuggestReply = await client.request('tools/call', { name: 'suggest_expression_completions', arguments: { text: '$st.ow', caret: 6, variableTypes: { $st: 'station' }, limit: 20 } });
    assert.equal(exprSuggestReply.error, undefined);
    assert.equal(JSON.parse(String(exprSuggestReply.result?.content?.[0]?.text || '{}')).suggestions?.[0]?.insert, 'owner');
    const depGraphReply = await client.request('tools/call', { name: 'get_mod_dependency_graph', arguments: {} });
    assert.equal(depGraphReply.error, undefined);
    const depGraphResult = JSON.parse(String(depGraphReply.result?.content?.[0]?.text || '{}'));
    assert.equal(depGraphResult.extensionsRoot, undefined);
    assert.equal(depGraphResult.counts?.mods, 1);
    const overrideMapReply = await client.request('tools/call', { name: 'get_extension_override_map', arguments: { file: 'libraries/jobs.xml' } });
    assert.equal(overrideMapReply.error, undefined);
    assert.equal(JSON.parse(String(overrideMapReply.result?.content?.[0]?.text || '{}')).entries?.[0]?.winner, 'mod_b');
    const patchTargetsReply = await client.request('tools/call', { name: 'list_patch_targets', arguments: { q: 'wares', limit: 10 } });
    assert.equal(patchTargetsReply.error, undefined);
    assert.equal(JSON.parse(String(patchTargetsReply.result?.content?.[0]?.text || '{}')).items?.[0]?.id, 'libraries/wares.xml');
    const synthPatchReply = await client.request('tools/call', { name: 'synthesize_xml_patch', arguments: { editedXml: '<wares/>', vanillaXml: '<wares/>' } });
    assert.equal(synthPatchReply.error, undefined);
    const synthPatchResult = JSON.parse(String(synthPatchReply.result?.content?.[0]?.text || '{}'));
    assert.equal(synthPatchResult.diffXml.length, 262144);
    assert.equal(synthPatchResult.diffXmlTruncated, true);
    assert.equal(synthPatchResult.ops.length, 200);
    assert.equal(synthPatchResult.opsTruncated, true);
    const galaxyMapReply = await client.request('tools/call', { name: 'get_galaxy_map', arguments: { q: 'Cluster_01' } });
    assert.equal(galaxyMapReply.error, undefined);
    assert.equal(JSON.parse(String(galaxyMapReply.result?.content?.[0]?.text || '{}')).sectors?.[0]?.macro, 'Cluster_01_Sector001_macro');
    const getLeaseReply = await client.request('tools/call', { name: 'get_driver_lease', arguments: {} });
    assert.equal(getLeaseReply.error, undefined);
    assert.equal(JSON.parse(String(getLeaseReply.result?.content?.[0]?.text || '{}')).driverLease?.held, false);
    const acquireLeaseReply = await client.request('tools/call', { name: 'manage_driver_lease', arguments: { action: 'acquire', driver: 'codex-ui', ttlMs: 60000 } });
    assert.equal(acquireLeaseReply.error, undefined);
    assert.equal(JSON.parse(String(acquireLeaseReply.result?.content?.[0]?.text || '{}')).driverLease?.driver, 'codex-ui');
    const conflictLeaseReply = await client.request('tools/call', { name: 'manage_driver_lease', arguments: { action: 'acquire', driver: 'conflict-fixture' } });
    assert.equal(conflictLeaseReply.result?.isError, true);
    assert.equal(JSON.parse(String(conflictLeaseReply.result?.content?.[0]?.text || '{}')).code, 'DRIVER_LEASE_HELD');
    const patSearchReply = await client.request('tools/call', { name: 'search_pattern_library', arguments: { domain: 'md' } });
    assert.equal(patSearchReply.error, undefined);
    assert.equal(JSON.parse(String(patSearchReply.result?.content?.[0]?.text || '{}')).count, 1);
    const patExportReply = await client.request('tools/call', { name: 'export_pattern_library', arguments: {} });
    assert.equal(patExportReply.error, undefined);
    assert.equal(JSON.parse(String(patExportReply.result?.content?.[0]?.text || '{}')).schemaVersion, 'x4forge.pattern-library.v1');
    const patRecordReply = await client.request('tools/call', {
      name: 'record_pattern_candidate',
      arguments: {
        id: 'pat_live_fixture',
        domain: 'md',
        title: 'Live Fixture Pattern',
        intentSignature: 'md.fixture.live',
        snippetBody: '<cue name="LiveFixture"/>',
        staticClean: true,
      },
    });
    assert.equal(patRecordReply.error, undefined);
    assert.equal(JSON.parse(String(patRecordReply.result?.content?.[0]?.text || '{}')).pattern?.status, 'verified_static');
    const patReceiptReply = await client.request('tools/call', {
      name: 'record_pattern_receipt',
      arguments: {
        patternId: 'pat_live_fixture',
        modId: 'fixture_mod',
        sourceHash: 'abc123',
        staticClean: true,
        gameSessionId: 'gs_1',
        debugLogClean: true,
        metrics: { pitfallCount: 0, pollingTimerCount: 0, runtimeCostMs: 0.5 },
      },
    });
    assert.equal(patReceiptReply.error, undefined);
    assert.equal(JSON.parse(String(patReceiptReply.result?.content?.[0]?.text || '{}')).promotedTo, 'canonical');
    const patRevertReply = await client.request('tools/call', {
      name: 'revert_pattern_promotion',
      arguments: { patternId: 'pat_live_fixture', reason: 'fixture check' },
    });
    assert.equal(patRevertReply.error, undefined);
    assert.equal(JSON.parse(String(patRevertReply.result?.content?.[0]?.text || '{}')).pattern?.status, 'verified_static');
    const patSyncReply = await client.request('tools/call', {
      name: 'sync_pattern_library',
      arguments: { schemaVersion: 'x4forge.pattern-library.v1', patterns: [] },
    });
    assert.equal(patSyncReply.error, undefined);
    assert.equal(JSON.parse(String(patSyncReply.result?.content?.[0]?.text || '{}')).ok, true);
    assert.deepEqual(routeCalls.map(call => `${call.method} ${call.path}`), [
      'POST /api/agent/project/validate/check',
      'GET /api/agent/workspace',
      'GET /api/agent/lang/element-explain?file=md%2Fx.xml&tag=cue',
      'GET /api/agent/readiness',
      'GET /api/agent/runtime-debugger?expect=cue_fixture%2Cmarker_fixture',
      'POST /api/agent/expressions/check',
      'GET /api/agent/history?kind=deploy&limit=10',
      'GET /api/agent/compile/result?id=cvr_fixture_1',
      'GET /api/agent/validation/last?modId=compile_fixture&checkSource=1',
      'GET /api/agent/proof?fromPath=compile_fixture',
      'GET /api/agent/project/brief?fromPath=compile_fixture',
      'GET /api/agent/reference/status?observe=1',
      'GET /api/agent/reference/suggest?kind=ware&q=energy&limit=10',
      'GET /api/agent/reference/effective-file?path=libraries%2Ffactions.xml',
      'GET /api/agent/object-index?q=ware&kind=ware&limit=150',
      'POST /api/agent/reference/simulate-diff',
      'POST /api/agent/log-diagnose',
      'POST /api/agent/suggest/expression',
      'GET /api/agent/extensions/dependency-graph',
      'GET /api/agent/override-map?file=libraries%2Fjobs.xml',
      'GET /api/agent/patch-targets?q=wares&limit=10',
      'POST /api/agent/xpath-synth',
      'GET /api/agent/galaxy-map?q=Cluster_01',
      'GET /api/agent/lease',
      'POST /api/agent/lease',
      'POST /api/agent/lease',
      'GET /api/agent/patterns?domain=md',
      'GET /api/agent/patterns/export',
      'POST /api/agent/patterns/record',
      'POST /api/agent/patterns/receipt',
      'POST /api/agent/patterns/revert',
      'POST /api/agent/patterns/sync',
    ], 'current-contract execution must use current capability routes');

    routeCalls.length = 0;
    const invalidListParams = await client.request('tools/list', { ignored: true });
    assert.equal(invalidListParams.error?.code, -32602, 'tools/list must reject undeclared params');
    const invalidListCursor = await client.request('tools/list', { cursor: 'not-issued' });
    assert.equal(invalidListCursor.error?.code, -32602, 'tools/list must reject a cursor that this one-page inventory did not issue');
    const invalidCallEnvelope = await client.request('tools/call', { name: 'readiness', arguments: {}, ignored: true });
    assert.equal(invalidCallEnvelope.error?.code, -32602, 'tools/call must reject undeclared envelope fields');
    const invalidCallArgumentsShape = await client.request('tools/call', { name: 'readiness', arguments: 'not-an-object' });
    assert.equal(invalidCallArgumentsShape.error?.code, -32602, 'tools/call arguments must be an object when supplied');
    for (const invalid of [
      { name: 'validate_mod', arguments: {} },
      { name: 'validate_mod', arguments: { fromPath: 42 } },
      { name: 'author_check', arguments: { files: [{ path: 'md/x.xml', content: 42 }] } },
      { name: 'readiness', arguments: { apply: true } },
      { name: 'readiness', arguments: { constructor: 'x' } },
      { name: 'explain_element', arguments: { tag: 'cue', recordBaseline: true } },
      { name: 'author_check', arguments: { files: [{ path: 'md/x.xml', content: '<mdscript/>', ignored: true }] } },
      { name: 'author_check', arguments: { files: [{ path: 'md/x.xml', content: '<mdscript/>', toString: 'x' }] } },
      { name: 'runtime_debugger', arguments: { expect: 42 } },
      { name: 'runtime_debugger', arguments: { expect: 'e'.repeat(RUNTIME_EXPECT_MAX_LENGTH + 1) } },
      { name: 'runtime_debugger', arguments: { expect: 'cue_fixture', logPath: 'C:\\Users\\Fixture\\debuglog.txt' } },
      { name: 'runtime_debugger', arguments: { modId: 'x4_runtime_fixture' } },
      { name: 'check_expression', arguments: {} },
      { name: 'check_expression', arguments: { expression: 'x'.repeat(4097) } },
      { name: 'check_expression', arguments: { expression: '$x', variableTypes: { $x: 42 } } },
      { name: 'check_expression', arguments: { expression: '$x', recordBaseline: true } },
      { name: 'inspect_expression', arguments: {} },
      { name: 'inspect_expression', arguments: { expression: 'x'.repeat(4097) } },
      { name: 'inspect_expression', arguments: { expression: '$x', variableTypes: { $x: 42 } } },
      { name: 'inspect_expression', arguments: { expression: '$x', recordBaseline: true } },
      { name: 'lookup_text', arguments: { ...TEXT_LOOKUP, language: 0 } },
      { name: 'lookup_text', arguments: { ...TEXT_LOOKUP, id: '7' } },
      { name: 'lookup_text', arguments: { ...TEXT_LOOKUP, page: Number.MAX_SAFE_INTEGER + 1 } },
      { name: 'lookup_text', arguments: { ...TEXT_LOOKUP, path: 't/0001-L049.xml' } },
      { name: 'list_action_history', arguments: { limit: 0 } },
      { name: 'list_action_history', arguments: { limit: 1001 } },
      { name: 'list_action_history', arguments: { unknown: true } },
      { name: 'get_compile_result', arguments: {} },
      { name: 'get_compile_result', arguments: { id: 42 } },
      { name: 'get_last_validation_verdict', arguments: { checkSource: '2' } },
      { name: 'get_mod_proof', arguments: { write: true } },
      { name: 'get_agent_brief', arguments: {} },
      { name: 'get_reference_status', arguments: { observe: '2' } },
      { name: 'search_reference_symbols', arguments: { kind: 'ware' } },
      { name: 'search_reference_symbols', arguments: { kind: 'unknown', q: 'x' } },
      { name: 'read_reference_file', arguments: {} },
      { name: 'search_x4_objects', arguments: { limit: 201 } },
      { name: 'simulate_xml_diff', arguments: { path: 'libraries/wares.xml' } },
      { name: 'diagnose_game_log', arguments: { modId: 'x', tail: 't'.repeat(524289) } },
      { name: 'suggest_expression_completions', arguments: {} },
      { name: 'suggest_expression_completions', arguments: { text: '$x.', limit: 201 } },
      { name: 'suggest_expression_completions', arguments: { text: '$x.', variableTypes: { $x: 42 } } },
      { name: 'get_mod_dependency_graph', arguments: { extra: true } },
      { name: 'get_extension_override_map', arguments: {} },
      { name: 'list_patch_targets', arguments: { limit: 101 } },
      { name: 'synthesize_xml_patch', arguments: {} },
      { name: 'synthesize_xml_patch', arguments: { editedXml: 'x'.repeat(524289) } },
      { name: 'get_galaxy_map', arguments: { q: 'x'.repeat(257) } },
      { name: 'get_ai_spend_status', arguments: { extra: true } },
      { name: 'preview_contract_glue', arguments: { mode: 'unknown' } },
      { name: 'preview_contract_glue', arguments: { scriptPrefix: 'p'.repeat(65) } },
      { name: 'audit_workspace_patches', arguments: { mode: 'invalid' } },
      { name: 'inspect_schema_domain', arguments: { refresh: '2' } },
      { name: 'inspect_schema_domain', arguments: { domain: 'd'.repeat(129) } },
      { name: 'list_reference_manifest_files', arguments: { role: 'bogus' } },
      { name: 'list_reference_manifest_files', arguments: { q: 'q'.repeat(257) } },
      { name: 'get_live_bridge_state', arguments: { extra: true } },
      { name: 'get_runtime_control_status', arguments: { command: 'reloadui' } },
      { name: 'analyze_cue_telemetry', arguments: { cueNames: [42] } },
      { name: 'get_game_log_status', arguments: { modId: 'm'.repeat(129) } },
      { name: 'get_studio_preferences', arguments: { extra: true } },
      { name: 'get_driver_lease', arguments: { extra: true } },
      { name: 'manage_driver_lease', arguments: {} },
      { name: 'manage_driver_lease', arguments: { action: 'acquire', ttlMs: 1000 } },
      { name: 'manage_driver_lease', arguments: { action: 'acquire', unknown: true } },
      { name: 'critique_md_graph', arguments: { mode: 'bogus' } },
      { name: 'explain_md_graph', arguments: { diagnostic: { severity: 'fatal', message: 'bad' } } },
      { name: 'simulate_md_graph', arguments: { seed: { $x: [] } } },
      { name: 'diagnose_workspace_nodes', arguments: { links: [] } },
      { name: 'search_pattern_library', arguments: { domain: 'bogus_domain' } },
      { name: 'export_pattern_library', arguments: { extra: true } },
      { name: 'record_pattern_candidate', arguments: { id: 'pat_x', domain: 'md' } },
      { name: 'record_pattern_receipt', arguments: { patternId: 'pat_x', modId: 'm', sourceHash: 'h', staticClean: 'yes' } },
      { name: 'revert_pattern_promotion', arguments: {} },
      { name: 'sync_pattern_library', arguments: { schemaVersion: 'x4forge.pattern-library.v1' } },
    ]) {
      const denied = await client.request('tools/call', invalid);
      assert.equal(denied.error?.code, -32602, `${invalid.name} malformed input must fail before HTTP`);
    }
    assert.deepEqual(routeCalls, [], 'schema-invalid MCP arguments reached the Forge API');

    endpointMode = 'empty-json';
    const emptyResponse = await client.request('tools/call', { name: 'validate_mod', arguments: { fromPath: 'fixture' } });
    assert.equal((emptyResponse.result as any)?.isError, true, 'empty successful API envelope must fail the MCP call');
    endpointMode = 'invalid-json';
    const invalidJsonResponse = await client.request('tools/call', { name: 'readiness', arguments: {} });
    assert.equal((invalidJsonResponse.result as any)?.isError, true, 'non-JSON successful API response must fail the MCP call');
    endpointMode = 'missing-fields';
    const incompleteEnvelope = await client.request('tools/call', { name: 'explain_element', arguments: { tag: 'cue' } });
    assert.equal((incompleteEnvelope.result as any)?.isError, true,
      'successful API response missing canonical output fields must fail the MCP call');
    const incompleteRuntime = await client.request('tools/call', { name: 'runtime_debugger', arguments: {} });
    assert.equal((incompleteRuntime.result as any)?.isError, true,
      'runtime debugger must fail closed when a required verdict field is missing');
    assert.match(String(incompleteRuntime.result?.content?.[0]?.text || ''), /verdict/,
      'runtime debugger malformed payload failure must name the missing verdict field');
    endpointMode = 'missing-workspace-snapshot';
    const missingSnapshot = await client.request('tools/call', { name: 'get_workspace', arguments: {} });
    assert.equal((missingSnapshot.result as any)?.isError, true,
      'workspace.read@2 must fail closed when the API omits snapshotHash');
    assert.match(String(missingSnapshot.result?.content?.[0]?.text || ''), /snapshotHash/,
      'workspace.read@2 failure must name the missing snapshotHash field');
    endpointMode = 'normal';
  });

  mode = 'live';
  await withMcp(baseUrl, async client => {
    const xmlTool = (await toolsFor(client)).find(tool => tool.name === 'get_xml_references');
    assert.ok(xmlTool, 'current discovery must register the XML reference tool');
    assert.equal(xmlTool._meta?.['x4forge/capabilityId'], 'project.xml.references');
    assert.equal(xmlTool._meta?.['x4forge/capabilityVersion'], 1);
    assert.match(xmlTool.description, /Projection limit:/, 'curated projection limits must be visible in discovery');
    routeCalls.length = 0;
    const focus = { origin: 'project', path: 'assets/fixture_0.xml', line: 4, column: 9 };
    const reply = await client.request('tools/call', { name: 'get_xml_references', arguments: { focus } });
    assert.equal(reply.error, undefined);
    assert.equal(reply.result?.isError, undefined, 'an incomplete analysis is an authoritative result, not a transport error');
    const result = JSON.parse(String(reply.result?.content?.[0]?.text || '{}'));
    const fixture = xmlReferenceFixture();
    assert.deepEqual(routeCalls, [{
      method: 'POST', path: '/api/agent/project/xml-references',
      body: { focus, maxDepth: 2, maxNodes: 60, maxEdges: 120, includeSource: false },
    }], 'XML tool must use the canonical addressed read route with bounded defaults and no inline workspace');
    assert.equal(result.ok, fixture.ok);
    assert.equal(result.schemaVersion, fixture.schemaVersion);
    assert.equal(result.signature, fixture.signature);
    assert.deepEqual(result.coverage, fixture.coverage, 'projection must preserve service coverage, including partial-scope truth');
    assert.equal(result.context.workspaceId, MCP_WORKSPACE_ID);
    assert.equal(result.context.inputFingerprint, fixture.context!.inputFingerprint);
    assert.equal(result.context.corpusSignature, fixture.context!.corpusSignature);
    assert.equal(result.context.corpusGeneration, fixture.context!.corpusGeneration);
    assert.equal(result.context.usedSourceSignature, fixture.context!.usedSourceSignature);
    assert.deepEqual(result.files.map((file: any) => file.id), fixture.files.slice(0, 256).map(file => file.id));
    assert.deepEqual(result.nodes.map((file: any) => file.id), fixture.nodes.slice(0, 60).map(file => file.id),
      'projection must never fabricate nodes for unresolved or omitted files');
    assert.deepEqual(result.edges.map((edge: any) => edge.status), fixture.edges.slice(0, 120).map(edge => edge.status));
    assert.deepEqual(result.edges[0].location, fixture.edges[0].location, 'authored one-based source evidence must survive');
    assert.deepEqual(result.edges[0].targetIds, fixture.edges[0].targetIds.slice(0, 16));
    assert.equal(result.edges[0].targetIdCount, 20);
    assert.equal(result.edges[0].targetIdsTruncated, true);
    assert.deepEqual(result.edges[0].candidates, fixture.edges[0].candidates!.slice(0, 16));
    assert.equal(result.edges[0].candidateCount, 20);
    assert.equal(result.edges[0].candidatesTruncated, true);
    assert.deepEqual(result.edges[1].targetIds, [], 'missing targets must stay unresolved without fabricated fallback');
    assert.equal(result.edges[1].targetId, undefined);
    assert.deepEqual(result.projection, {
      fileCount: 260, returnedFileCount: 256, nodeCount: 61, returnedNodeCount: 60, edgeCount: 123, returnedEdgeCount: 120,
      candidateCountInReturnedEdges: 20, returnedCandidateCount: 16, targetIdCountInReturnedEdges: 20, returnedTargetIdCount: 16,
      truncated: true, sourceIncluded: false,
      omittedFields: ['preview', 'files.sourcePaths', 'nodes.sourcePaths', 'context.nativeSourceFolder'],
    });
    assert.equal(JSON.stringify(result).includes('SOURCE PREVIEW MUST NOT LEAK'), false);
    assert.equal(JSON.stringify(result).includes(runtimeHostileHome), false);
    const smaller = await client.request('tools/call', {
      name: 'get_xml_references', arguments: { focus, maxDepth: 0, maxNodes: 3, maxEdges: 5 },
    });
    const smallerResult = JSON.parse(String(smaller.result?.content?.[0]?.text || '{}'));
    assert.deepEqual(routeCalls.at(-1)?.body, { focus, maxDepth: 0, maxNodes: 3, maxEdges: 5, includeSource: false });
    assert.equal(smallerResult.nodes.length, 3);
    assert.equal(smallerResult.edges.length, 5);
    routeCalls.length = 0;
    for (const args of [
      {}, { focus: { path: focus.path } }, { focus: { ...focus, origin: 'disk' } },
      { focus: { ...focus, path: 42 } }, { focus: { ...focus, apply: true } },
      { focus, workspace: { files: [] } }, { focus, project: { files: [] } }, { focus, includeSource: true },
      { focus, fromPath: 'fixture' }, { focus, sourceFolder: runtimeHostileHome },
      { focus, maxDepth: 3 }, { focus, maxNodes: 1.5 },
    ]) {
      const denied = await client.request('tools/call', { name: 'get_xml_references', arguments: args });
      assert.equal(denied.error?.code, -32602, 'malformed XML reference arguments must fail schema checks before HTTP');
    }
    for (const args of [
      { focus: { ...focus, path: '../outside.xml' } }, { focus: { ...focus, path: runtimeHostileHome } },
      { focus: { ...focus, line: 0 } }, { focus: { ...focus, column: 1_000_000_001 } },
      { focus, maxNodes: 0 }, { focus, maxNodes: 61 }, { focus, maxEdges: 121 },
    ]) {
      const denied = await client.request('tools/call', { name: 'get_xml_references', arguments: args });
      assert.equal(denied.result?.isError, true, 'out-of-bounds XML reference arguments must fail before HTTP');
    }
    assert.deepEqual(routeCalls, [], 'rejected XML reference arguments reached the Forge API');
    for (const fixtureMode of [
      'missing-fields', 'xml-wrong-schema', 'xml-wrong-workspace', 'xml-invalid-status', 'xml-invalid-location', 'xml-output-budget',
    ] as const) {
      endpointMode = fixtureMode;
      const denied = await client.request('tools/call', { name: 'get_xml_references', arguments: { focus } });
      assert.equal(denied.result?.isError, true, `${fixtureMode}: invalid service results must not become a success or fabricated graph`);
      assert.equal(String(denied.result?.content?.[0]?.text || '').includes('"nodes"'), false,
        `${fixtureMode}: rejection must not contain fallback nodes`);
    }
    endpointMode = 'normal';
  });

  mode = 'live';
  await withMcp(baseUrl, async client => {
    const tools = await toolsFor(client);
    for (const [index, name] of PERFORMANCE_TOOLS.entries()) {
      const tool = tools.find(candidate => candidate.name === name);
      assert.ok(tool, `live discovery omitted ${name}`);
      assert.equal(tool._meta?.['x4forge/capabilityId'], ['performance.read', 'performance.collect', 'performance.profile'][index]);
      assert.equal(tool._meta?.['x4forge/capabilityVersion'], 1);
    }
    routeCalls.length = 0;
    const read = await client.request('tools/call', { name: 'get_forge_performance', arguments: {} });
    assert.equal(read.error, undefined);
    assert.equal(read.result?.isError, undefined);
    const report = JSON.parse(String(read.result?.content?.[0]?.text || '{}'));
    const fixture = performanceReportFixture();
    assert.deepEqual(routeCalls, [{ method: 'GET', path: '/api/agent/performance', body: null }], 'snapshot reads must not start captures');
    assert.equal(report.schemaVersion, fixture.schemaVersion);
    assert.deepEqual(report.coverage, fixture.coverage);
    assert.deepEqual(report.control, fixture.control, 'cooldown, loss and unsupported-producer evidence must survive');
    assert.deepEqual(report.backend.drops, fixture.backend.drops);
    assert.deepEqual(report.backend.selfOverhead, fixture.backend.selfOverhead);
    assert.equal(report.backend.selfOverhead.recordMs, null, 'clock failure must not become zero recording cost');
    assert.equal(report.backend.selfOverhead.snapshotMs, null);
    assert.equal(report.backend.selfOverhead.snapshotScope, 'completed-prior-snapshots-including-serialization-and-freeze');
    assert.equal(report.backend.drops.staleFinishes, 10, 'cross-generation finishes must remain visible');
    assert.equal(report.control.collectionCleanupUnconfirmed, true);
    assert.equal(report.control.abortListenerCleanupUnconfirmed, true);
    assert.equal(report.control.failedTimerCount, 1);
    assert.deepEqual(report.backend.coverage, fixture.backend.coverage);
    assert.equal(report.backend.operations.length, 32);
    assert.equal(report.backend.operations[0].name, 'fixture.operation_39');
    assert.equal(report.backend.operations[0].p50Ms, null);
    assert.equal(report.backend.operations[0].histogram, undefined);
    assert.deepEqual(report.backend.recentSlowOperations, fixture.backend.recentSlowOperations.slice(-16));
    assert.deepEqual(report.backend.resources, fixture.backend.resources.slice(-20));
    assert.equal(report.backend.resources[0].rssBytes, null, 'unavailable memory must not become a zero estimate');
    assert.deepEqual(report.backend.projection, { operationCount: 40, scannedOperationCount: 40, returnedOperationCount: 32,
      slowOperationCount: 20, returnedSlowOperationCount: 16, resourceSampleCount: 25, returnedResourceSampleCount: 20,
      truncated: true, omittedFields: ['operations.histogram'] });
    assert.equal(report.caches.projectValidation.accountedBytes, 600);
    assert.equal(report.caches.projectValidation.lua.hits, 1);
    assert.equal(report.caches.projectValidation.effectiveSchema.entries, 5);
    assert.equal(JSON.stringify(report).includes(runtimeHostileHome), false, 'unreviewed cache/report fields must not leak private paths');

    const capture = await client.request('tools/call', { name: 'start_forge_performance_capture', arguments: {} });
    assert.equal(capture.result?.isError, undefined);
    assert.deepEqual(routeCalls.at(-1), { method: 'POST', path: '/api/agent/performance/collection',
      body: { durationMs: 60000, intervalMs: 2000, eventLoopDelay: false } });
    const captured = JSON.parse(String(capture.result?.content?.[0]?.text || '{}'));
    assert.deepEqual(captured.control, fixture.control);
    assert.equal(captured.backend.resources.length, 20);
    await client.request('tools/call', { name: 'start_forge_performance_capture', arguments: { durationMs: 900000, intervalMs: 60000, eventLoopDelay: true } });
    assert.deepEqual(routeCalls.at(-1)?.body, { durationMs: 900000, intervalMs: 60000, eventLoopDelay: true });

    const profile = await client.request('tools/call', { name: 'profile_forge_backend', arguments: {} });
    assert.equal(profile.result?.isError, undefined);
    assert.deepEqual(routeCalls.at(-1), { method: 'POST', path: '/api/agent/performance/profile',
      body: { durationMs: 250, samplingIntervalMicros: 1000, maxFunctions: 16 } });
    const profiled = JSON.parse(String(profile.result?.content?.[0]?.text || '{}'));
    const profileFixture = performanceProfileFixture();
    assert.deepEqual(profiled.functions, profileFixture.functions.slice(0, 16));
    assert.deepEqual(profiled.omitted, profileFixture.omitted);
    assert.deepEqual(profiled.coverage, profileFixture.coverage);
    assert.equal(profiled.requestedDurationMs, 250);
    assert.equal(profiled.observedDurationMs, 350);
    assert.equal(profiled.delayedStopMs, 100);
    assert.equal(profiled.sampleCount, null);
    assert.equal(profiled.functions[0].selfSampleMicros, null);
    assert.deepEqual(profiled.projection, { functionCount: 40, returnedFunctionCount: 16, truncated: true });
    assert.equal(profiled.rawProfile, undefined);
    assert.equal(JSON.stringify(profiled).includes(runtimeHostileHome), false);
    const larger = await client.request('tools/call', { name: 'profile_forge_backend', arguments: { durationMs: 2000, samplingIntervalMicros: 100000, maxFunctions: 32 } });
    assert.equal(JSON.parse(String(larger.result?.content?.[0]?.text || '{}')).functions.length, 32);
    assert.deepEqual(routeCalls.at(-1)?.body, { durationMs: 2000, samplingIntervalMicros: 100000, maxFunctions: 32 });

    routeCalls.length = 0;
    for (const name of PERFORMANCE_TOOLS) {
      for (const args of [{ workspace: {} }, { command: 'anything' }, { sourceFolder: runtimeHostileHome }, { rawProfile: true }]) {
        const denied = await client.request('tools/call', { name, arguments: args });
        assert.equal(denied.error?.code, -32602, `${name} accepted undeclared arguments`);
      }
    }
    for (const [name, args] of [
      ['start_forge_performance_capture', { durationMs: 999 }], ['start_forge_performance_capture', { durationMs: 900001 }],
      ['start_forge_performance_capture', { intervalMs: 999 }], ['start_forge_performance_capture', { intervalMs: 60001 }],
      ['profile_forge_backend', { durationMs: 99 }], ['profile_forge_backend', { durationMs: 2001 }],
      ['profile_forge_backend', { samplingIntervalMicros: 999 }], ['profile_forge_backend', { samplingIntervalMicros: 100001 }],
      ['profile_forge_backend', { maxFunctions: 0 }], ['profile_forge_backend', { maxFunctions: 33 }],
    ] as const) {
      const denied = await client.request('tools/call', { name, arguments: args });
      assert.equal(denied.result?.isError, true, `${name} must reject out-of-bounds collection/profiling`);
    }
    for (const [name, args] of [
      ['start_forge_performance_capture', { durationMs: 1000.5 }], ['start_forge_performance_capture', { eventLoopDelay: 'yes' }],
      ['profile_forge_backend', { maxFunctions: 1.5 }], ['get_forge_performance', { durationMs: 1000 }],
    ] as const) {
      assert.equal((await client.request('tools/call', { name, arguments: args })).error?.code, -32602);
    }
    assert.deepEqual(routeCalls, [], 'invalid performance arguments reached HTTP');
    for (const fixtureMode of ['performance-missing-metric', 'performance-foreign-producer', 'performance-invalid-coverage',
      'performance-missing-overhead-cost', 'performance-invalid-overhead-scope', 'performance-missing-cleanup-status'] as const) {
      endpointMode = fixtureMode;
      const denied = await client.request('tools/call', { name: 'get_forge_performance', arguments: {} });
      assert.equal(denied.result?.isError, true, `${fixtureMode} must fail closed`);
      assert.equal(String(denied.result?.content?.[0]?.text || '').includes('"operations"'), false, 'invalid results must not create fallback evidence');
    }
    endpointMode = 'performance-private-module';
    assert.equal((await client.request('tools/call', { name: 'profile_forge_backend', arguments: {} })).result?.isError, true);
    for (const [fixtureMode, code] of [
      ['performance-profile-disabled', 'PROFILE_DISABLED'], ['performance-profile-busy', 'PROFILE_BUSY'], ['performance-profile-cooldown', 'PROFILE_RATE_LIMITED'],
    ] as const) {
      endpointMode = fixtureMode;
      const denied = await client.request('tools/call', { name: 'profile_forge_backend', arguments: {} });
      assert.equal(denied.result?.isError, true);
      assert.deepEqual(JSON.parse(String(denied.result?.content?.[0]?.text || '{}')), { ok: false, code, error: 'Bounded profile unavailable.' });
    }
    for (const fixtureMode of ['performance-http-conflict', 'performance-http-cooldown'] as const) {
      endpointMode = fixtureMode;
      for (const [name, route] of [
        ['profile_forge_backend', '/api/agent/performance/profile'],
        ['start_forge_performance_capture', '/api/agent/performance/collection'],
      ] as const) {
        routeCalls.length = 0;
        const denied = await client.request('tools/call', { name, arguments: {} });
        assert.equal(denied.result?.isError, true);
        assert.equal(routeCalls.length, 1, 'HTTP overlap/cooldown rejection must not retry or start another capture');
        assert.equal(routeCalls[0].path, route);
        if (name === 'profile_forge_backend' || fixtureMode === 'performance-http-conflict') {
          const failure = JSON.parse(String(denied.result?.content?.[0]?.text || '{}'));
          assert.equal(failure.ok, false);
          assert.equal(failure.code, name === 'start_forge_performance_capture' ? 'PERFORMANCE_COLLECTION_BUSY'
            : fixtureMode === 'performance-http-conflict' ? 'PROFILE_BUSY' : 'PROFILE_RATE_LIMITED');
          assert.equal(failure.error, 'Bounded capture refused.');
          assert.equal(failure.functions, undefined);
          assert.equal(failure.backend, undefined);
        }
      }
    }
    endpointMode = 'performance-http-cleanup';
    const uncertain = await client.request('tools/call', { name: 'profile_forge_backend', arguments: {} });
    assert.equal(uncertain.result?.isError, true);
    assert.deepEqual(JSON.parse(String(uncertain.result?.content?.[0]?.text || '{}')),
      { ok: false, code: 'PROFILE_CLEANUP_UNCONFIRMED', error: 'Bounded capture refused.' }, 'HTTP cleanup uncertainty must keep its typed refusal');
    for (const fixtureMode of ['performance-http-status-mismatch', 'performance-http-invalid-failure'] as const) {
      endpointMode = fixtureMode;
      const denied = await client.request('tools/call', { name: 'profile_forge_backend', arguments: {} });
      assert.equal(denied.result?.isError, true);
      assert.equal(String(denied.result?.content?.[0]?.text || '').includes('"ok"'), false,
        'malformed or contradictory HTTP failures must not be fabricated into typed profile results');
    }
    endpointMode = 'normal';
  });

  mode = 'legacy';
  await withMcp(baseUrl, async client => {
    const legacyTools = await toolsFor(client);
    assert.deepEqual(legacyTools.map(tool => tool.name), LEGACY_TOOLS, 'legacy fallback changed the curated MCP inventory');
    assert.equal(legacyTools.find(tool => tool.name === 'runtime_debugger'), undefined,
      'runtime debugger must not bypass live capability discovery through legacy fallback');
    const legacyExpression = await client.request('tools/call', { name: 'check_expression', arguments: { expression: '$x' } });
    assert.equal(legacyExpression.error?.code, -32602, 'expression check requires live capability discovery');
    routeCalls.length = 0;
    const legacyLookup = await client.request('tools/call', { name: 'lookup_text', arguments: TEXT_LOOKUP });
    assert.equal(legacyLookup.error?.code, -32602, 'literal text lookup requires current discovery');
    const legacyInspect = await client.request('tools/call', { name: 'inspect_expression', arguments: EXPRESSION_INSPECTION_INPUT });
    assert.equal(legacyInspect.error?.code, -32602, 'expression inspection requires current discovery');
    assert.deepEqual(routeCalls, [], 'legacy discovery must keep literal text lookup and expression inspection off HTTP');
    const legacyXmlReferences = await client.request('tools/call', {
      name: 'get_xml_references', arguments: { focus: { origin: 'project', path: 'assets/fixture_0.xml' } },
    });
    assert.equal(legacyXmlReferences.error?.code, -32602, 'XML references must not gain authority from legacy fallback');
    for (const name of PERFORMANCE_TOOLS) {
      assert.equal((await client.request('tools/call', { name, arguments: {} })).error?.code, -32602,
        `${name} must not acquire authority from legacy discovery`);
    }
    assert.ok(legacyTools.every(tool => tool._meta?.['x4forge/contractVersion'] === 'legacy-static-fallback'));
    const legacyWorkspaceTool = legacyTools.find(tool => tool.name === 'get_workspace');
    assert.equal(legacyWorkspaceTool?._meta?.['x4forge/capabilityVersion'], 1,
      'legacy get_workspace must identify its workspace.read@1 compatibility projection');
    assert.match(String(legacyWorkspaceTool?.description || ''), /no complete snapshotHash/i);
    routeCalls.length = 0;
    const legacyCall = await client.request('tools/call', { name: 'validate_mod', arguments: { fromPath: 'fixture' } });
    assert.equal(legacyCall.error, undefined, legacyCall.error?.message);
    assert.equal(legacyCall.result?.content?.[0]?.type, 'text');
    endpointMode = 'missing-workspace-snapshot';
    const legacyWorkspace = await client.request('tools/call', { name: 'get_workspace', arguments: {} });
    assert.equal((legacyWorkspace.result as any)?.isError, undefined,
      'reviewed legacy workspace.read@1 response must remain callable without snapshotHash');
    const legacyWorkspaceSummary = JSON.parse(String(legacyWorkspace.result?.content?.[0]?.text || '{}'));
    assert.equal(legacyWorkspaceSummary.snapshotHash, undefined);
    assert.equal(legacyWorkspaceSummary.snapshotHashAvailable, false);
    assert.equal(legacyWorkspaceSummary.compatibility, 'workspace.read@1');
    endpointMode = 'normal';
    assert.deepEqual(routeCalls, [
      { method: 'POST', path: '/api/agent/project/validate', body: { fromPath: 'fixture' } },
      { method: 'GET', path: '/api/agent/workspace', body: null },
    ], 'legacy calls must use bounded compatibility routes and preserve workspace.read@1 truth');
  });

  mode = 'legacy';
  await withMcp(baseUrl, async client => {
    await toolsFor(client);
    mode = 'outage';
    const unavailableTools = await toolsFor(client);
    const unavailableWorkspaceTool = unavailableTools.find(tool => tool.name === 'get_workspace');
    assert.equal(unavailableWorkspaceTool?._meta?.['x4forge/capabilityVersion'], 1,
      'a positively identified reviewed legacy server may retain its bounded v1 adapter through an outage');
    routeCalls.length = 0;
    const validationCall = await client.request('tools/call', { name: 'validate_mod', arguments: { fromPath: 'fixture' } });
    assert.equal(validationCall.result?.content?.[0]?.type, 'text');
    const explanationCall = await client.request('tools/call', { name: 'explain_element', arguments: { tag: 'cue' } });
    assert.equal(explanationCall.result?.content?.[0]?.type, 'text');
    endpointMode = 'missing-workspace-snapshot';
    const unavailableWorkspace = await client.request('tools/call', { name: 'get_workspace', arguments: {} });
    assert.equal((unavailableWorkspace.result as any)?.isError, undefined,
      'positively identified legacy workspace.read@1 may remain available through a transient discovery outage');
    endpointMode = 'normal';
    assert.deepEqual(routeCalls.map(call => `${call.method} ${call.path}`), [
      'POST /api/agent/project/validate',
      'GET /api/agent/lang/hover?file=md%2Fx.xml&tag=cue',
      'GET /api/agent/lang/attrs?file=md%2Fx.xml&tag=cue',
      'GET /api/agent/workspace',
    ], 'transient outage after reviewed legacy discovery must retain only the old-server-compatible calls');
  });

  mode = 'malformed';
  await withMcp(baseUrl, async client => {
    assert.deepEqual(await toolsFor(client), [], 'malformed current contract must fail closed');
    const deniedCall = await client.request('tools/call', { name: 'validate_mod', arguments: { fromPath: 'fixture' } });
    assert.equal(deniedCall.error?.code, -32602, 'malformed current contract must also block direct tools/call');
  });

  for (const invalidMode of [
    'current-missing', 'unknown-envelope', 'primitive', 'wrong-hash', 'unauthorized', 'forbidden',
    'wrong-workspace', 'authority-wrong-hash', 'effective-malformed', 'effective-missing', 'effective-expanded',
  ] as const) {
    mode = invalidMode;
    await withMcp(baseUrl, async client => {
      assert.deepEqual(await toolsFor(client), [], `${invalidMode} capability discovery must fail closed`);
      const deniedCall = await client.request('tools/call', { name: 'validate_mod', arguments: { fromPath: 'fixture' } });
      assert.equal(deniedCall.error?.code, -32602, `${invalidMode} must also block direct tools/call`);
    });
  }

  mode = 'incomplete';
  await withMcp(baseUrl, async client => {
    assert.deepEqual(await toolsFor(client), [], 'correctly hashed incomplete v1 descriptor must fail closed');
    mode = 'legacy';
    assert.deepEqual(await toolsFor(client), [], 'legacy downgrade after malformed current discovery must remain fail closed');
    mode = 'live';
    await client.waitForNotification('notifications/tools/list_changed');
    assert.deepEqual((await toolsFor(client)).map(tool => tool.name), EXPECTED_TOOLS,
      'a later valid current contract must notify and recover a process blocked by malformed discovery');
  });

  for (const invalidMode of [
    'duplicate-id', 'binding-collision', 'fixed-body-type', 'mcp-alias-collision', 'extra-field', 'api-path', 'api-dot-path', 'open-input',
  ] as const) {
    mode = invalidMode;
    await withMcp(baseUrl, async client => {
      assert.deepEqual(await toolsFor(client), [], `${invalidMode} correctly hashed contract must fail closed`);
      const deniedCall = await client.request('tools/call', { name: 'validate_mod', arguments: { fromPath: 'fixture' } });
      assert.equal(deniedCall.error?.code, -32602, `${invalidMode} contract must also block direct tools/call`);
    });
  }

  mode = 'narrowed';
  await withMcp(baseUrl, async client => {
    const narrowedTools = await toolsFor(client);
    assert.deepEqual(narrowedTools.map(tool => tool.name), CUSTOM_TOOLS,
      'custom exact identity must retain public capabilities while narrowing protected tools');
    routeCalls.length = 0;
    const ungrantedLookup = await client.request('tools/call', { name: 'lookup_text', arguments: TEXT_LOOKUP });
    assert.equal(ungrantedLookup.error?.code, -32602, 'literal text lookup must require its own exact grant');
    for (const name of PERFORMANCE_TOOLS) {
      assert.equal((await client.request('tools/call', { name, arguments: {} })).error?.code, -32602,
        `${name} must require its own exact grant`);
    }
    assert.deepEqual(routeCalls, [], 'ungranted literal text lookup or performance tools reached HTTP');
    const narrowedAuthorityHash = narrowedTools[0]?._meta?.['x4forge/authorityHash'];
    assert.match(String(narrowedAuthorityHash || ''), /^[a-f0-9]{64}$/,
      'narrowed live tools must carry the effective authority hash');
    mode = 'legacy';
    const stickyAfterLegacyDowngrade = await toolsFor(client);
    assert.deepEqual(stickyAfterLegacyDowngrade.map(tool => tool.name), CUSTOM_TOOLS,
      'reviewed legacy downgrade after live narrowing must not widen the MCP inventory');
    assert.ok(stickyAfterLegacyDowngrade.every(tool =>
      tool._meta?.['x4forge/contractVersion'] === 'legacy-sticky-live' &&
      tool._meta?.['x4forge/authorityHash'] === narrowedAuthorityHash),
    'legacy downgrade must retain the accepted live contract and authority receipts');
    assert.equal(stickyAfterLegacyDowngrade.find(tool => tool.name === 'get_workspace'), undefined,
      'legacy downgrade must not acquire a workspace.read@1 compatibility projection');
    const excludedAfterLegacy = await client.request('tools/call', { name: 'compile_workspace', arguments: {} });
    assert.equal(excludedAfterLegacy.error?.code, -32602,
      'legacy downgrade must not make an excluded tool directly callable');
    routeCalls.length = 0;
    const allowedAfterLegacy = await client.request('tools/call', {
      name: 'validate_mod', arguments: { fromPath: 'fixture' },
    });
    assert.equal(allowedAfterLegacy.error, undefined, allowedAfterLegacy.error?.message);
    assert.deepEqual(routeCalls.map(call => `${call.method} ${call.path}`), ['POST /api/agent/project/validate/check'],
      'legacy downgrade after live authority must retain current routes, not compatibility adapters');
    const schemaBarrier = armDiscoveryFixtureBarrier('/api/agent/schema');
    let timeoutTools: Promise<any[]> | undefined;
    try {
      await schemaBarrier.arrived();
      timeoutTools = toolsFor(client);
      void timeoutTools.catch(() => {});
      const joined = await client.request('ping');
      assert.equal(joined.error, undefined, 'timeout waiter must enter before the fresh schema is released');
      mode = 'hung';
      const schemaCallsBeforeRelease = discoveryCalls.filter(call => call.path === '/api/agent/schema').length;
      schemaBarrier.release();
      assert.deepEqual({
        sameNext: schemaBarrier.release() === undefined,
        schemaCalls: discoveryCalls.filter(call => call.path === '/api/agent/schema').length,
      }, { sameNext: true, schemaCalls: schemaCallsBeforeRelease + 1 },
      'repeated timeout release must neither arm another barrier nor invoke the handler twice');
      const stickyAfterTimeout = await timeoutTools;
      assert.deepEqual(stickyAfterTimeout.map(tool => tool.name), CUSTOM_TOOLS,
        'timeout after live narrowing must not widen the MCP inventory');
      assert.ok(stickyAfterTimeout.every(tool => tool._meta?.['x4forge/contractVersion'] === 'unavailable-sticky-live'));
      console.log('MCP discovery causal control PASS: fresh-schema/pre-header-timeout=unavailable-sticky-live; inventory=5.');
    } finally {
      schemaBarrier.dispose();
      await timeoutTools?.catch(() => {});
    }
    mode = 'live';
    assert.deepEqual((await toolsFor(client)).map(tool => tool.name), CUSTOM_TOOLS,
      'a broader later live contract must not re-expand a process after narrowing');
  });

  mode = 'live';
  await withMcp(baseUrl, async client => {
    assert.deepEqual((await toolsFor(client)).map(tool => tool.name), EXPECTED_TOOLS);
    mode = 'outage';
    assert.deepEqual((await toolsFor(client)).map(tool => tool.name), EXPECTED_TOOLS.filter(name => !['lookup_text', 'check_expression', 'inspect_expression', 'get_xml_references', ...PERFORMANCE_TOOLS, ...DIAGNOSTIC_READ_TOOLS].includes(name)),
      'literal text, expression, XML reference, performance and diagnostic read tools require current discovery even when other tools retain prior authority');
    routeCalls.length = 0;
    const staleLookup = await client.request('tools/call', { name: 'lookup_text', arguments: TEXT_LOOKUP });
    assert.equal(staleLookup.error?.code, -32602, 'stale discovery cannot authorize a direct literal text lookup');
    const staleInspect = await client.request('tools/call', { name: 'inspect_expression', arguments: EXPRESSION_INSPECTION_INPUT });
    assert.equal(staleInspect.error?.code, -32602, 'stale discovery cannot authorize a direct expression inspection');
    assert.deepEqual(routeCalls, [], 'stale literal text lookup or expression inspection reached HTTP');
    const staleExpression = await client.request('tools/call', { name: 'check_expression', arguments: { expression: '$x' } });
    assert.equal(staleExpression.error?.code, -32602, 'stale discovery cannot authorize a direct expression check');
    const staleXmlReferences = await client.request('tools/call', {
      name: 'get_xml_references', arguments: { focus: { origin: 'project', path: 'assets/fixture_0.xml' } },
    });
    assert.equal(staleXmlReferences.error?.code, -32602, 'stale discovery cannot authorize a direct XML reference map');
    routeCalls.length = 0;
    for (const name of PERFORMANCE_TOOLS) {
      assert.equal((await client.request('tools/call', { name, arguments: {} })).error?.code, -32602,
        `${name} must not acquire authority from stale discovery`);
    }
    for (const [name, args] of [
      ['list_action_history', {}],
      ['get_compile_result', { id: 'cvr_fixture_1' }],
      ['get_last_validation_verdict', {}],
      ['get_mod_proof', {}],
      ['get_agent_brief', { fromPath: 'compile_fixture' }],
      ['get_reference_status', {}],
      ['search_reference_symbols', { kind: 'ware', q: 'energy' }],
      ['read_reference_file', { path: 'libraries/factions.xml' }],
      ['search_x4_objects', {}],
      ['simulate_xml_diff', { path: 'libraries/factions.xml', content: '<diff/>' }],
      ['diagnose_game_log', { modId: 'compile_fixture', tail: '' }],
    ] as const) {
      assert.equal((await client.request('tools/call', { name, arguments: args })).error?.code, -32602,
        `${name} must not acquire authority from stale discovery`);
    }
    assert.deepEqual(routeCalls, [], 'stale performance or diagnostic read tools reached HTTP');
    mode = 'live';
    assert.deepEqual((await toolsFor(client)).map(tool => tool.name), EXPECTED_TOOLS,
      'a successful discovery restores the expression tool');
    mode = 'alias-narrowed';
    await client.waitForNotification('notifications/tools/list_changed');
    assert.deepEqual(await toolsFor(client), [],
      'a substituted descriptor that is locally well-formed but not byte-equivalent to canonical must fail closed');
    const deniedSubstitutedCall = await client.request('tools/call', { name: 'validate_mod', arguments: { fromPath: 'fixture' } });
    assert.equal(deniedSubstitutedCall.error?.code, -32602,
      'descriptor substitution must also block direct tools/call');
    mode = 'live';
    await client.waitForNotification('notifications/tools/list_changed');
    assert.deepEqual((await toolsFor(client)).map(tool => tool.name), EXPECTED_TOOLS,
      'a later valid actor-effective contract must recover after a substituted descriptor is removed');
  });

  mode = 'v2';
  await withMcp(baseUrl, async client => {
    assert.deepEqual(await toolsFor(client), [], 'unsupported capability descriptor version must not run the v1 adapter');
  });

  mode = 'hung';
  await withMcp(baseUrl, async client => {
    const hungStarted = Date.now();
    const hungTools = await toolsFor(client);
    const hungElapsed = Date.now() - hungStarted;
    assert.deepEqual(hungTools, [], 'pre-first-discovery outage must not expose a broad static inventory');
    assert.ok(hungElapsed >= 1_500 && hungElapsed < 4_500, `hung discovery fallback took ${hungElapsed} ms`);
    mode = 'live';
    const recovered = await toolsFor(client);
    assert.deepEqual(recovered.map(tool => tool.name), EXPECTED_TOOLS, 'same-process discovery did not recover after the server became live');
    assert.ok(recovered.every(tool => tool._meta?.['x4forge/contractVersion'] === 'forge.capability.v1'));
    console.log(`MCP capability selftest PASS: read=${READ_TOOLS.length}, write=${WRITE_TOOLS.length}, deploy=${recovered.length}; exact custom narrowing, legacy-only fallback, authenticated effective discovery, canonical-subset checks, fail-closed negatives, sticky monotonicity, and same-process recovery after ${hungElapsed} ms.`);
  });
} finally {
  await stop(server);
}
}

async function runAuthoredNavigationMcpSelftest(fixture: AuthoredNavigationFixture): Promise<void> {
  const other = AUTHORED_NAVIGATION_FIXTURES.find(candidate => candidate.family !== fixture.family)!;
  const started = performance.now();
  const port = await listen(server);
  const baseUrl = 'http://127.0.0.1:' + port;
  const completed: string[] = [];
  const run = async (test: (client: McpClient) => Promise<void>) => {
    const client = await startPrivateNativeReplayMcp(baseUrl, { key: MCP_KEY, workspaceId: MCP_WORKSPACE_ID });
    try { await test(client); } finally {
      await client.close();
      assert.equal(client.child.exitCode, 0, 'the exact MCP child must exit cleanly');
    }
  };
  try {
    const descriptor = findForgeCapability(fixture.id);
    assert.ok(descriptor?.surfaces.mcp.some(tool => tool.id === fixture.tool),
      'the actual Forge capability registry must advertise the authored navigation MCP projection');
    for (const deniedMode of ['legacy', 'read', fixture.readOnly, 'wrong-workspace'] as const) {
      mode = deniedMode;
      routeCalls.length = 0;
      await run(async client => {
        assert.equal((await toolsFor(client)).some(tool => tool.name === fixture.tool), false, deniedMode);
        const refused = await client.request('tools/call', { name: fixture.tool, arguments: fixture.args });
        assert.equal(refused.error?.code, -32602, deniedMode);
        assert.deepEqual(routeCalls, []);
      });
      completed.push('refusal: ' + deniedMode);
    }
    mode = fixture.allowed;
    routeCalls.length = 0;
    discoveryCalls.length = 0;
    await run(async client => {
      const tools = await toolsFor(client);
      assert.deepEqual(tools.map(tool => tool.name), ['list_schema_domains', fixture.tool, 'explain_element']);
      const navigation = tools.find(tool => tool.name === fixture.tool)!;
      assert.equal(navigation._meta?.['x4forge/capabilityId'], fixture.id);
      assert.equal(navigation._meta?.['x4forge/capabilityVersion'], 1);
      assert.deepEqual(navigation.inputSchema.required, ['project', 'path', 'offset', 'mode']);
      assert.equal(navigation.inputSchema.properties.project.additionalProperties, false);
      assert.equal(navigation.inputSchema.properties.project.properties.files.items.additionalProperties, false);
      assert.ok(discoveryCalls.some(call => call.path === '/api/agent/capabilities/effective'));
      assert.ok(discoveryCalls.every(call => call.authorization === 'Bearer ' + MCP_KEY && call.workspaceId === MCP_WORKSPACE_ID));
      completed.push('exact grant and schema');
      const deniedOther = await client.request('tools/call', { name: other.tool, arguments: other.args });
      assert.equal(deniedOther.error?.code, -32602, 'an authored navigation grant is independent across script families');
      assert.deepEqual(routeCalls, []);
      completed.push('other script family requires its own grant');

      const invoke = (args: unknown = fixture.args) => client.request('tools/call', { name: fixture.tool, arguments: args });
      const projection = (reply: JsonRpcMessage) => {
        assert.equal(reply.error, undefined);
        assert.equal(reply.result?.isError, undefined, reply.result?.content?.[0]?.text);
        return JSON.parse(String(reply.result?.content?.[0]?.text));
      };
      const rejected = async (args: unknown = fixture.args) => {
        const reply = await invoke(args);
        assert.equal(reply.result?.isError, true);
        assert.equal(reply.result?.content?.[0]?.text?.includes(AUTHORED_NAVIGATION_SECRET), false);
        return reply;
      };
      const base = authoredNavigationEvidence(fixture, fixture.args);
      const scope = { schemaVersion: base.schemaVersion, workspaceId: base.workspaceId, inputHash: base.inputHash, scope: base.scope };
      assert.deepEqual(projection(await invoke()), { ...scope, status: 'resolved', locations: [fixture.location] });
      assert.deepEqual(routeCalls, [{ method: 'POST', path: fixture.route, body: fixture.args }],
        'forward exact XML, raw paths, ordered payload and omitted source using the bound workspace header');
      completed.push('exact request and definition');

      const references = { ...fixture.args, mode: 'references', includeDeclaration: true };
      assert.deepEqual(projection(await invoke(references)), { ...scope, status: 'resolved', locations: [fixture.location] });
      assert.deepEqual(routeCalls.at(-1)?.body, references);
      authoredNavigationReply = evidence => ({ ...evidence, status: 'resolved', locations: [] });
      assert.deepEqual(projection(await invoke({ ...references, includeDeclaration: false })), { ...scope, status: 'resolved', locations: [] });
      await rejected();
      for (const status of ['not-found', 'not-a-literal', 'ambiguous']) {
        authoredNavigationReply = evidence => ({ ...evidence, status });
        assert.deepEqual(projection(await invoke()), { ...scope, status });
      }
      for (const reason of ['focus', 'inventory', 'source', 'limit']) {
        authoredNavigationReply = evidence => ({ ...evidence, status: 'unavailable', reason });
        assert.deepEqual(projection(await invoke(references)), { ...scope, status: 'unavailable', reason });
      }
      completed.push('finite result modes');

      routeCalls.length = 0;
      for (const args of [
        {}, { ...fixture.args, workspaceId: MCP_WORKSPACE_ID },
        { ...fixture.args, offset: 8_388_609 }, { ...fixture.args, mode: 'go-to-definition' },
        { ...fixture.args, project: { ...fixture.args.project, sourceFolder: 'private' } },
        { ...fixture.args, project: { ...fixture.args.project, files: [{ path: fixture.directory + '/File.xml', kind: fixture.family }] } },
      ]) assert.equal((await invoke(args)).error?.code, -32602);
      await rejected({ ...fixture.args, project: { ...fixture.args.project,
        files: Array.from({ length: 513 }, (_, index) => ({ path: fixture.directory + '/File' + index + '.xml' })) } });
      assert.deepEqual(routeCalls, []);
      completed.push('closed input schemas and file count');

      for (const overrides of [
        { schemaVersion: other.schemaVersion }, { workspaceId: 'ws_222222222222222222222222' },
        { inputHash: '0'.repeat(64) }, { sourceHash: '0'.repeat(64) }, { modId: 'different_mod' },
        { scope: 'filesystem' }, { sourceHashScope: 'filesystem' }, { source: AUTHORED_NAVIGATION_SECRET },
        { locations: [{ ...fixture.location, file: fixture.directory + '/Other.xml' }] },
        { locations: [{ ...fixture.location, file: fixture.wrongFamilyPath }] },
        { locations: [{ ...fixture.location, file: '../' + fixture.location.file }] },
        { locations: [{ ...fixture.location, end: fixture.location.start }] },
        { locations: [{ ...fixture.location, excerpt: AUTHORED_NAVIGATION_SECRET }] },
        { locations: Array.from({ length: 2050 }, () => fixture.location) },
      ]) {
        authoredNavigationReply = evidence => ({ ...evidence, status: 'resolved', locations: [fixture.location], ...overrides });
        await rejected(references);
      }
      completed.push('hostile response refuses without leaking source');

      routeCalls.length = 0;
      authoredNavigationHttp = 'redirect';
      await rejected();
      assert.deepEqual(routeCalls, [{ method: 'POST', path: fixture.route, body: fixture.args }]);
      authoredNavigationHttp = 'denied';
      assert.match(String((await rejected()).result?.content?.[0]?.text), /HTTP 403/);
      authoredNavigationHttp = 'success';
      completed.push('redirect and error-body refusal');

      routeCalls.length = 0;
      mode = 'outage';
      assert.deepEqual((await toolsFor(client)).map(tool => tool.name), ['list_schema_domains', 'explain_element']);
      assert.equal((await invoke()).error?.code, -32602);
      assert.deepEqual(routeCalls, []);
      completed.push('live grant withdrawn during discovery outage');
    });
  } finally {
    mode = 'live';
    authoredNavigationHttp = 'success';
    authoredNavigationReply = resolvedAuthoredNavigation;
    await stop(server);
  }
  assert.equal(server.listening, false);
  console.log(JSON.stringify({ suite: fixture.family + '-navigation-mcp', pass: true, checks: completed,
    seconds: (performance.now() - started) / 1000, actualMcpChild: true, listenerRetired: true }));
}

// This owner tests the actual stdio child against an explicitly private HTTP fixture.
// Missing aliases are a feature prerequisite failure, never cancellation evidence.
const NATIVE_MCP_FIXTURE_TOOLS = [
  { name: 'get_forge_native_performance', id: 'performance.native.read', method: 'GET', path: '/api/agent/performance/native', operation: 'read' },
  { name: 'start_forge_native_performance_capture', id: 'performance.native.collect', method: 'POST', path: '/api/agent/performance/native/collection', operation: 'start' },
  { name: 'stop_forge_native_performance_capture', id: 'performance.native.stop', method: 'POST', path: '/api/agent/performance/native/stop', operation: 'stop' },
] as const;
type NativeMcpOperation = (typeof NATIVE_MCP_FIXTURE_TOOLS)[number]['operation'];
type NativeMcpReport = {
  schemaVersion: 'forge.native-performance.report.v1'; operation: NativeMcpOperation; ok: boolean; code?: string;
  availability: NativeBrokerView['availability']; unavailableReason: NativeBrokerView['unavailableReason'];
  ownership: 'none' | 'self' | 'other' | 'operator'; status: NativeBrokerView | null;
};
const NATIVE_MCP_BACKEND_ID = 'backend_fixture_1113';
const NATIVE_MCP_INSTANCE_ID = 'native_fixture_1113';
const NATIVE_MCP_CAPTURE_ID = 'capture_fixture_1113';
const NATIVE_MCP_IDENTITY = { expectedBackendInstanceId: NATIVE_MCP_BACKEND_ID, expectedNativeInstanceId: NATIVE_MCP_INSTANCE_ID };
const NATIVE_MCP_STOP = { ...NATIVE_MCP_IDENTITY, captureId: NATIVE_MCP_CAPTURE_ID };
// Root's frozen public HTTP map; this fixture does not derive policy from handlers.
const NATIVE_MCP_HTTP_FAILURES = {
  NATIVE_PERFORMANCE_INPUT_INVALID: 400, NATIVE_PERFORMANCE_BUSY: 409, NATIVE_PERFORMANCE_CAPTURE_MISMATCH: 409,
  NATIVE_PERFORMANCE_IDENTITY_MISMATCH: 409, NATIVE_PERFORMANCE_PREEMPTED: 409, NATIVE_PERFORMANCE_CLEANUP_UNCONFIRMED: 409,
  NATIVE_PERFORMANCE_DISPOSED: 503, NATIVE_PERFORMANCE_UNAVAILABLE: 503, NATIVE_PERFORMANCE_RETIRED: 503,
  NATIVE_PERFORMANCE_AUTHORITY_REVOKED: 403, NATIVE_PERFORMANCE_NOT_OWNER: 403,
  NATIVE_PERFORMANCE_CONTROL_TIMEOUT: 408, NATIVE_PERFORMANCE_ABORTED: 408, NATIVE_PERFORMANCE_PROTOCOL_ERROR: 502,
  NATIVE_PERFORMANCE_READER_LIMIT: 429, NATIVE_PERFORMANCE_START_FAILED: 500, NATIVE_PERFORMANCE_REQUEST_FAILED: 500,
} as const;

function nativeMcpReportFixture(operation: NativeMcpOperation, unavailable = false): NativeMcpReport {
  if (unavailable) return { schemaVersion: 'forge.native-performance.report.v1', operation, ok: true,
    availability: 'unavailable', unavailableReason: 'transport-absent', ownership: 'none', status: null };
  const source = performanceSnapshotFixture();
  const producer = { component: 'extension-host' as const, scope: 'shared-process' as const, pid: 4242, instanceId: NATIVE_MCP_INSTANCE_ID };
  const snapshot: ForgePerformanceSnapshot = { ...source, producer: { ...producer },
    operations: [{ ...source.operations[0], name: 'native.command', histogram: {
      upperBoundsMs: [...FORGE_PERFORMANCE_HISTOGRAM_MS], counts: FORGE_PERFORMANCE_HISTOGRAM_MS.map((_value, index) => index === 0 ? 1 : 0),
    } }],
    recentSlowOperations: [{ name: 'native.command', durationMs: 105, outcome: 'ok', atUnixMs: null }],
    resources: source.resources.slice(0, 2),
  };
  const active = operation !== 'stop';
  const status: NativeBrokerView = {
    schemaVersion: 'forge.native-performance.broker.v1', backendInstanceId: NATIVE_MCP_BACKEND_ID,
    availability: 'ready', unavailableReason: null,
    native: { schemaVersion: 'forge.native-performance.status.v1', producer, disposed: false,
      collectionActive: active, captureId: active ? NATIVE_MCP_CAPTURE_ID : null,
      collectionStartedAtUnixMs: 1000, collectionExpiresAtUnixMs: active ? 61000 : null,
      intervalMs: 2000, eventLoopDelayMonitoring: false, resourceSamples: 2, resourceErrors: 0,
      throttledSamples: 0, counterResets: 0, sampleOverheadMs: 0.5, lastResourceError: null,
      collectionStopDelayMs: active ? null : 5, collectionCleanupUnconfirmed: false,
      ownedTimerCount: active ? 1 : 0, failedTimerCount: 0, lastStopReason: active ? null : 'requested' },
    pending: null, cancellation: 'none', cleanupUnconfirmed: false, orphaned: false, captureOwned: active,
    readSubscribers: 0, snapshot: operation === 'read' ? snapshot : null, snapshotAgeMs: operation === 'read' ? 25 : null,
    lastRefreshOutcome: 'ok', rejectedMessages: 0, lateResults: 1, droppedSnapshots: 2, timerCleanupUnconfirmed: false,
  };
  return { schemaVersion: 'forge.native-performance.report.v1', operation, ok: true, availability: 'ready',
    unavailableReason: null, ownership: active ? 'self' : 'none', status };
}

function nativeMcpDescriptorFixtures(): ForgeCapabilityDescriptorV1[] {
  return NATIVE_MCP_FIXTURE_TOOLS.map((tool): ForgeCapabilityDescriptorV1 => {
    const identityProperties = { expectedBackendInstanceId: { type: 'string', maxLength: 128 },
      expectedNativeInstanceId: { type: 'string', maxLength: 128 } };
    return {
      id: tool.id, version: 1, title: `Native fixture ${tool.operation}`, description: 'Explicit bounded native telemetry fixture.',
      inputSchema: tool.operation === 'read' ? { type: 'object', properties: {}, additionalProperties: false }
        : { type: 'object', properties: tool.operation === 'stop' ? { ...identityProperties, captureId: { type: 'string', maxLength: 128 } }
          : { ...identityProperties, durationMs: { type: 'integer' }, intervalMs: { type: 'integer' }, eventLoopDelay: { type: 'boolean' } },
        required: tool.operation === 'stop' ? ['expectedBackendInstanceId', 'expectedNativeInstanceId', 'captureId']
          : ['expectedBackendInstanceId', 'expectedNativeInstanceId'], additionalProperties: false },
      outputSchema: { type: 'object', properties: { schemaVersion: { type: 'string' }, operation: { type: 'string' }, ok: { type: 'boolean' },
        code: { type: 'string' }, availability: { type: 'string' }, unavailableReason: { type: ['string', 'null'] },
        ownership: { type: 'string' }, status: { type: ['object', 'null'] } },
      required: ['schemaVersion', 'operation', 'ok', 'availability', 'unavailableReason', 'ownership', 'status'], additionalProperties: false },
      context: { workspace: 'none', profile: 'none' }, access: { public: false, studioSession: true,
        agentScopes: tool.operation === 'read' ? ['read', 'write', 'deploy'] : ['write', 'deploy'] },
      effects: ['read', 'analyze'], confirmation: 'none',
      apiBindings: [{ method: tool.method, path: tool.path, inputLocation: tool.operation === 'read' ? 'none' : 'body', role: 'primary' }],
      surfaces: { ui: [], cli: [], mcp: [{ id: tool.name, status: 'partial',
        anchor: `vscode-extension/mcp/x4forge-mcp.cjs::name: "${tool.name}"`, note: 'Shared-process native telemetry; no function profile.' }],
      agentApi: true, builtInHarness: [], externalAgents: [] },
    };
  }).sort((left, right) => left.id.localeCompare(right.id));
}

async function runNativePerformanceMcpSelftest(): Promise<void> {
  type Grant = 'explicit' | 'absent' | 'backend-only' | 'wrong-version' | 'read-scope' | 'invalid-read-control';
  type HttpRow = { path: string; method: string; body: unknown; ended: boolean; aborted: boolean; response: http.ServerResponse; release(): void };
  const checks: Array<{ name: string; pass: boolean; outcome: 'pass' | 'fail' | 'blocked'; detail?: string }> = [];
  const descriptors = nativeMcpDescriptorFixtures();
  const nativeContract = buildForgeCapabilityContract(sha256, descriptors);
  const rows: HttpRow[] = [];
  const responses = new Set<http.ServerResponse>();
  let grant: Grant = 'explicit';
  let hold: 'none' | 'discovery' | 'native' | 'native-body' | 'oversized-native-body' = 'none';
  let unavailable = false;
  let featureReady = false;
  let responseTransform: ((value: NativeMcpReport) => unknown) | undefined;
  let responseStatus = 200;
  let nextNativeId = 1_000_000;
  const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const waitFor = async (predicate: () => boolean, label: string, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, `${label}: missing actual ownership witness`);
      await delay(20);
    }
  };
  const fixtureAuthority = () => {
    const scope = grant === 'read-scope' || grant === 'invalid-read-control' ? 'read' : 'write';
    const identities = (grant === 'absent' ? [] : grant === 'backend-only' ? ['performance.read@1', 'performance.collect@1', 'performance.profile@1']
      : grant === 'read-scope' ? ['performance.native.read@1']
        : descriptors.map(capability => `${capability.id}@${grant === 'wrong-version' ? 2 : 1}`)).sort();
    const constraint = grant === 'absent' ? null : { capabilityIdentities: identities, allowedEffects: ['read', 'analyze'] };
    const selected = descriptors.filter(capability => capability.access.agentScopes.some(candidate => candidate === scope)
      && constraint !== null && identities.includes(`${capability.id}@1`));
    const selectedIds = new Set(selected.map(capability => `${capability.id}@1`));
    const unsigned = { api_version: EFFECTIVE_API_VERSION, authority_schema_version: EFFECTIVE_SCHEMA_VERSION,
      actor: { kind: 'agent', label: 'native-private-fixture', keyId: 'key_native_fixture', scope, workspaceId: MCP_WORKSPACE_ID },
      route_policy: { version: ROUTE_POLICY_VERSION, hash: 'b'.repeat(64) }, constraint,
      capability_contract: buildForgeCapabilityContract(sha256, selected),
      exclusions: descriptors.filter(capability => !selectedIds.has(`${capability.id}@1`)).map(capability => ({
        capabilityIdentity: `${capability.id}@1`, code: capability.access.agentScopes.some(candidate => candidate === scope)
          ? 'CAPABILITY_NOT_GRANTED' : 'CAPABILITY_SCOPE_DENIED',
      })).sort((left, right) => left.capabilityIdentity.localeCompare(right.capabilityIdentity)) };
    return { ...unsigned, authority_hash: sha256(stableStringify(unsigned)) };
  };
  const nativeServer = http.createServer((request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${MCP_KEY}`, 'native fixture requires its explicit agent key');
    assert.equal(request.headers['x-workspace-id'], MCP_WORKSPACE_ID, 'native fixture never relies on a live/default workspace');
    responses.add(response);
    const pathname = request.url || '';
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; if (Buffer.byteLength(raw) > 4096) request.destroy(); });
    request.on('end', () => {
      const tool = NATIVE_MCP_FIXTURE_TOOLS.find(candidate => candidate.path === pathname && candidate.method === request.method);
      const discovery = pathname === '/api/agent/schema' || pathname === '/api/agent/capabilities/effective';
      const payload = () => discovery ? pathname === '/api/agent/schema'
        ? { api_version: '2026-07-30.agent.v4', capability_contract: nativeContract } : fixtureAuthority()
        : tool ? (responseTransform?.(nativeMcpReportFixture(tool.operation, unavailable)) ?? nativeMcpReportFixture(tool.operation, unavailable))
          : { error: 'Private native fixture route not found.' };
      const row: HttpRow = { path: pathname, method: request.method || '', body: raw ? JSON.parse(raw) : null,
        ended: false, aborted: false, response, release() {
          if (row.ended) return;
          row.ended = true;
          if (!response.headersSent) response.writeHead(discovery ? 200 : tool ? responseStatus : 404, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify(payload()));
        } };
      rows.push(row);
      response.once('close', () => { row.aborted = !response.writableFinished; responses.delete(response); });
      if (hold === 'oversized-native-body' && tool) {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        // The HTTP body deliberately never ends: refusal must follow a bounded
        // streaming parse, rather than buffering arbitrary data until the deadline.
        response.write(' '.repeat(4 * 1024 * 1024));
        return;
      }
      if (hold === 'discovery' && discovery || (hold === 'native' || hold === 'native-body') && tool) {
        if (hold === 'native-body' && tool) { response.writeHead(200, { 'Content-Type': 'application/json' }); response.write(' '); }
        return;
      }
      row.release();
    });
  });
  const privatePort = await listen(nativeServer);
  assert.notEqual(privatePort, 3000); assert.notEqual(privatePort, 3001);
  const privateUrl = `http://127.0.0.1:${privatePort}`;
  const nativeRows = () => rows.filter(row => NATIVE_MCP_FIXTURE_TOOLS.some(tool => tool.path === row.path));
  const send = (client: McpClient, name: string, args: Record<string, unknown>, id: number | string = nextNativeId++) => {
    client.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
    return id;
  };
  const cancel = (client: McpClient, requestId: number | string) => client.child.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason: 'owned native selftest cancellation' } })}\n`);
  const replies = (client: McpClient, id: number | string) => client.receivedMessages.filter(message => message.id === id);
  const responseFor = async (client: McpClient, id: number | string, timeoutMs = 4000) => {
    await waitFor(() => replies(client, id).length > 0, `RPC response ${id}`, timeoutMs);
    assert.equal(replies(client, id).length, 1, 'one response owns one request');
    return replies(client, id)[0];
  };
  const call = async (client: McpClient, name: string, args: Record<string, unknown> = {}) => responseFor(client, send(client, name, args));
  const decoded = (message: JsonRpcMessage): NativeMcpReport => {
    assert.equal(message.error, undefined, 'native request must reach its actual tool handler');
    assert.equal(message.result?.isError, undefined, 'valid native report cannot be a tool error');
    assert.equal(message.result?.content?.[0]?.type, 'text');
    return JSON.parse(message.result!.content![0].text!) as NativeMcpReport;
  };
  const rejected = (message: JsonRpcMessage) => assert.ok(message.error?.code === -32602 || message.result?.isError === true,
    'invalid native call/report must fail rather than return a successful tool result');
  const withNativeClient = async (action: (client: McpClient) => Promise<void>) => {
    rows.length = 0; hold = 'none'; unavailable = false; responseTransform = undefined; responseStatus = 200; grant = 'explicit';
    const client = await startMcp(privateUrl, { key: MCP_KEY, workspaceId: MCP_WORKSPACE_ID });
    try { await action(client); }
    finally {
      for (const response of responses) response.destroy();
      await client.close();
      assert.equal(client.child.exitCode, 0, 'native fixture child must retire through EOF without the fallback kill');
    }
  };
  const check = async (name: string, action: () => Promise<void>, prerequisite = true) => {
    if (prerequisite && !featureReady) { checks.push({ name, pass: false, outcome: 'blocked', detail: 'Native alias prerequisite absent; lifecycle behavior was not exercised.' }); return; }
    try { await action(); checks.push({ name, pass: true, outcome: 'pass' }); }
    catch (error) { checks.push({ name, pass: false, outcome: 'fail', detail: error instanceof Error ? error.message : String(error) }); }
  };
  try {
    await check('native_alias_prerequisite_exact_current_grants_and_closed_schemas', () => withNativeClient(async client => {
      const canonicalIds = nativeContract.capabilities.map(capability => capability.id);
      assert.deepEqual(canonicalIds, [...canonicalIds].sort(), 'Fixture canonical contract must already be ordered; the builder does not sort it.');
      const effectiveIds = fixtureAuthority().capability_contract.capabilities.map(capability => capability.id);
      assert.deepEqual(effectiveIds, [...effectiveIds].sort(), 'Fixture effective contract must preserve canonical descriptor order.');
      const tools = await toolsFor(client);
      assert.deepEqual(tools.map(tool => tool.name).sort(), NATIVE_MCP_FIXTURE_TOOLS.map(tool => tool.name).sort(),
        'Missing-feature prerequisite: actual native MCP aliases must exist before lifecycle tests can qualify cancellation.');
      for (const expected of NATIVE_MCP_FIXTURE_TOOLS) {
        const tool = tools.find(candidate => candidate.name === expected.name)!;
        assert.equal(tool._meta?.['x4forge/capabilityId'], expected.id);
        assert.equal(tool._meta?.['x4forge/capabilityVersion'], 1);
        assert.deepEqual(tool.inputSchema.required || [], expected.operation === 'read' ? []
          : expected.operation === 'start' ? ['expectedBackendInstanceId', 'expectedNativeInstanceId']
            : ['expectedBackendInstanceId', 'expectedNativeInstanceId', 'captureId']);
        for (const field of ['owner', 'pid', 'workspace', 'workspaceId', 'fromPath', 'rawProfile', 'persist']) assert.equal(tool.inputSchema.properties[field], undefined);
      }
      featureReady = true;
    }), false);
    await check('native_unavailable_read_has_no_fabricated_identity', () => withNativeClient(async client => {
      unavailable = true;
      assert.deepEqual(decoded(await call(client, NATIVE_MCP_FIXTURE_TOOLS[0].name)), nativeMcpReportFixture('read', true));
      assert.deepEqual(nativeRows().map(row => [row.method, row.path, row.body]), [['GET', '/api/agent/performance/native', null]]);
    }));
    await check('native_read_preserves_shared_producer_snapshot_unknowns_and_freshness', () => withNativeClient(async client => {
      const result = decoded(await call(client, NATIVE_MCP_FIXTURE_TOOLS[0].name));
      assert.deepEqual(result, nativeMcpReportFixture('read'));
      assert.equal(result.status?.snapshot?.resources[0].rssBytes, null);
      assert.equal(result.status?.snapshot?.selfOverhead.recordMs, null);
      assert.equal(nativeRows().length, 1);
    }));
    await check('native_start_ack_uses_flat_identity_defaults_and_never_returns_snapshot', () => withNativeClient(async client => {
      assert.deepEqual(decoded(await call(client, NATIVE_MCP_FIXTURE_TOOLS[1].name, NATIVE_MCP_IDENTITY)), nativeMcpReportFixture('start'));
      assert.deepEqual(nativeRows().map(row => [row.method, row.path, row.body]), [['POST', '/api/agent/performance/native/collection',
        { ...NATIVE_MCP_IDENTITY, durationMs: 60000, intervalMs: 2000, eventLoopDelay: false }]]);
    }));
    await check('native_start_preserves_protocol_boundary_options', () => withNativeClient(async client => {
      for (const options of [{ durationMs: 1000, intervalMs: 1000, eventLoopDelay: false },
        { durationMs: 900000, intervalMs: 60000, eventLoopDelay: true }]) {
        decoded(await call(client, NATIVE_MCP_FIXTURE_TOOLS[1].name, { ...NATIVE_MCP_IDENTITY, ...options }));
        assert.deepEqual(nativeRows().at(-1)?.body, { ...NATIVE_MCP_IDENTITY, ...options });
      }
      assert.equal(nativeRows().length, 2, 'each explicit POST is sent exactly once');
    }));
    await check('native_stop_targets_exact_capture_and_cleanup_ack', () => withNativeClient(async client => {
      assert.deepEqual(decoded(await call(client, NATIVE_MCP_FIXTURE_TOOLS[2].name, NATIVE_MCP_STOP)), nativeMcpReportFixture('stop'));
      assert.deepEqual(nativeRows().map(row => [row.method, row.path, row.body]), [['POST', '/api/agent/performance/native/stop', NATIVE_MCP_STOP]]);
      responseTransform = report => {
        const value = structuredClone(report);
        value.status!.native!.eventLoopDelayMonitoring = true;
        return value;
      };
      const monitoringStop = await call(client, NATIVE_MCP_FIXTURE_TOOLS[2].name, NATIVE_MCP_STOP);
      assert.equal(nativeRows().length, 2, 'the monitor-active stop rejection must follow an actual second HTTP response');
      rejected(monitoringStop);
    }));
    for (const deniedGrant of ['absent', 'backend-only', 'wrong-version', 'read-scope', 'invalid-read-control'] as const) {
      await check(`native_${deniedGrant}_grants_cannot_advertise_or_dispatch_controls`, () => withNativeClient(async client => {
        grant = deniedGrant;
        const tools = await toolsFor(client);
        const denied = deniedGrant === 'read-scope' ? NATIVE_MCP_FIXTURE_TOOLS.slice(1) : NATIVE_MCP_FIXTURE_TOOLS;
        assert.deepEqual(tools.map(tool => tool.name), deniedGrant === 'read-scope' ? [NATIVE_MCP_FIXTURE_TOOLS[0].name] : []);
        for (const tool of denied) assert.equal((await call(client, tool.name, tool.operation === 'stop' ? NATIVE_MCP_STOP : NATIVE_MCP_IDENTITY)).error?.code, -32602);
        assert.equal(nativeRows().length, 0, 'ungranted direct tools/call reached native HTTP');
      }));
    }
    await check('native_invalid_closed_inputs_are_rejected_before_http', () => withNativeClient(async client => {
      const invalid: Array<{ name: string; args: Record<string, unknown> }> = [];
      for (const field of ['owner', 'pid', 'workspace', 'workspaceId', 'expectedBackendInstanceId']) invalid.push({ name: NATIVE_MCP_FIXTURE_TOOLS[0].name, args: { [field]: 'forbidden' } });
      for (const tool of NATIVE_MCP_FIXTURE_TOOLS.slice(1)) {
        const valid = tool.operation === 'stop' ? NATIVE_MCP_STOP : NATIVE_MCP_IDENTITY;
        invalid.push({ name: tool.name, args: {} });
        for (const field of ['owner', 'pid', 'workspace', 'workspaceId', 'options', 'nonce', 'epoch']) invalid.push({ name: tool.name, args: { ...valid, [field]: 'forbidden' } });
        for (const field of ['expectedBackendInstanceId', 'expectedNativeInstanceId', ...(tool.operation === 'stop' ? ['captureId'] : [])]) {
          const missing: Record<string, unknown> = { ...valid }; delete missing[field];
          invalid.push({ name: tool.name, args: missing });
          for (const value of ['', 'short', 'x'.repeat(129), 'bad id123', null, 42]) invalid.push({ name: tool.name, args: { ...valid, [field]: value } });
        }
      }
      for (const [field, values] of Object.entries({ durationMs: [999, 900001, 1000.5, null], intervalMs: [999, 60001, 1000.5, null], eventLoopDelay: ['yes', 1, null] })) {
        for (const value of values) invalid.push({ name: NATIVE_MCP_FIXTURE_TOOLS[1].name, args: { ...NATIVE_MCP_IDENTITY, [field]: value } });
      }
      for (const sample of invalid) rejected(await call(client, sample.name, sample.args));
      assert.equal(nativeRows().length, 0, 'invalid native input reached HTTP');
    }));
    await check('native_malformed_public_report_envelopes_are_refused', () => withNativeClient(async client => {
      const changes: Array<(value: Record<string, unknown>) => void> = [
        value => { value.schemaVersion = 'forge.performance.report.v1'; }, value => { value.operation = 'start'; },
        value => { delete value.ok; }, value => { value.ok = 'true'; }, value => { value.availability = 'complete'; },
        value => { value.unavailableReason = 'invented'; }, value => { value.ownership = 'key_native_fixture'; },
        value => { delete value.status; }, value => { value.status = {}; }, value => { value.code = 'ARBITRARY_NATIVE_FAILURE'; value.ok = false; },
      ];
      for (const change of changes) {
        responseTransform = report => { const value = structuredClone(report) as unknown as Record<string, unknown>; change(value); return value; };
        rejected(await call(client, NATIVE_MCP_FIXTURE_TOOLS[0].name));
      }
      assert.equal(nativeRows().length, changes.length, 'each malformed response came from an actual native HTTP call');
    }));
    await check('native_foreign_producer_and_mismatched_snapshot_are_refused', () => withNativeClient(async client => {
      const independent = nativeMcpReportFixture('read');
      assert.notEqual(independent.status!.snapshot!.producer, independent.status!.native!.producer,
        'Mismatch fixture producers must be independent objects before mutation.');
      assert.deepEqual(independent.status!.snapshot!.producer, independent.status!.native!.producer);
      const changes: Array<(value: NativeMcpReport) => void> = [
        value => { Object.assign(value.status!.native!.producer, { component: 'backend', scope: 'owned-process' }); },
        value => { value.status!.snapshot!.producer.instanceId = 'foreign_native_instance'; },
        value => { value.status!.snapshot!.producer.pid++; },
        value => { Object.assign(value.status!.snapshot!.producer, { scope: 'owned-process' }); },
      ];
      for (const change of changes) {
        responseTransform = report => { const value = structuredClone(report); change(value); return value; };
        rejected(await call(client, NATIVE_MCP_FIXTURE_TOOLS[0].name));
      }
      assert.equal(nativeRows().length, changes.length);
    }));
    await check('native_control_reports_cannot_disclose_retained_read_snapshots', () => withNativeClient(async client => {
      responseTransform = report => ({ ...report, status: { ...report.status!, snapshot: nativeMcpReportFixture('read').status!.snapshot } });
      rejected(await call(client, NATIVE_MCP_FIXTURE_TOOLS[1].name, NATIVE_MCP_IDENTITY));
      rejected(await call(client, NATIVE_MCP_FIXTURE_TOOLS[2].name, NATIVE_MCP_STOP));
      assert.equal(nativeRows().length, 2);
      responseTransform = report => ({ ...report, status: { ...report.status!, snapshot: null, snapshotAgeMs: 123 } });
      const agedStart = await call(client, NATIVE_MCP_FIXTURE_TOOLS[1].name, NATIVE_MCP_IDENTITY);
      const agedStop = await call(client, NATIVE_MCP_FIXTURE_TOOLS[2].name, NATIVE_MCP_STOP);
      assert.equal(nativeRows().length, 4, 'both snapshot-age controls must receive actual HTTP responses before rejection assertions');
      rejected(agedStart);
      rejected(agedStop);
    }));
    await check('native_oversized_unfinished_http_body_is_aborted_before_transport_deadline', () => withNativeClient(async client => {
      hold = 'oversized-native-body';
      const id = send(client, NATIVE_MCP_FIXTURE_TOOLS[0].name, {});
      await waitFor(() => nativeRows().length === 1, 'oversized native HTTP body was actually requested');
      const result = await responseFor(client, id);
      assert.equal(result.result?.isError, true);
      assert.match(result.result!.content![0].text!, /NATIVE_PERFORMANCE_RESPONSE_INVALID/u);
      await waitFor(() => nativeRows()[0].aborted, 'bounded parser aborted the unfinished oversized response');
      assert.equal(nativeRows().length, 1);
    }));
    await check('native_successful_control_reports_require_the_requested_backend_and_native_identity', () => withNativeClient(async client => {
      for (const tool of NATIVE_MCP_FIXTURE_TOOLS.slice(1)) {
        for (const change of ['backend', 'native'] as const) {
          responseTransform = report => {
            const value = structuredClone(report);
            if (change === 'backend') value.status!.backendInstanceId = 'foreign_backend_1113';
            else value.status!.native!.producer.instanceId = 'foreign_native_1113';
            return value;
          };
          const result = await call(client, tool.name, tool.operation === 'start' ? NATIVE_MCP_IDENTITY : NATIVE_MCP_STOP);
          assert.equal(result.result?.isError, true);
          assert.match(result.result!.content![0].text!, /NATIVE_PERFORMANCE_RESPONSE_INVALID/u);
        }
      }
      assert.equal(nativeRows().length, 4);
    }));
    await check('native_closed_broker_refusals_are_tool_errors_and_post_is_never_retried', () => withNativeClient(async client => {
      for (const [code, status] of Object.entries(NATIVE_MCP_HTTP_FAILURES)) {
        responseStatus = status;
        responseTransform = report => {
          const value = structuredClone(report); value.ok = false; value.code = code;
          if (code === 'NATIVE_PERFORMANCE_UNAVAILABLE' || code === 'NATIVE_PERFORMANCE_AUTHORITY_REVOKED') {
            value.availability = 'unavailable'; value.unavailableReason = code === 'NATIVE_PERFORMANCE_UNAVAILABLE' ? 'transport-absent' : 'authority-revoked';
            value.status = null; value.ownership = 'none';
          } else if (code === 'NATIVE_PERFORMANCE_RETIRED') {
            value.availability = value.status!.availability = 'retired'; value.unavailableReason = value.status!.unavailableReason = 'retired';
          } else if (code === 'NATIVE_PERFORMANCE_DISPOSED') {
            value.availability = value.status!.availability = 'unavailable'; value.unavailableReason = value.status!.unavailableReason = 'producer-disposed';
            Object.assign(value.status!.native!, { disposed: true, collectionActive: false, captureId: null, ownedTimerCount: 0 });
            value.status!.captureOwned = false; value.ownership = 'none';
          } else if (code === 'NATIVE_PERFORMANCE_CLEANUP_UNCONFIRMED') {
            value.status!.cleanupUnconfirmed = value.status!.native!.collectionCleanupUnconfirmed = true;
          }
          if (code === 'NATIVE_PERFORMANCE_NOT_OWNER') value.ownership = 'other';
          return value;
        };
        const result = await call(client, NATIVE_MCP_FIXTURE_TOOLS[1].name, NATIVE_MCP_IDENTITY);
        assert.equal(result.error, undefined); assert.equal(result.result?.isError, true);
        const payload = JSON.parse(result.result!.content![0].text!) as NativeMcpReport;
        assert.equal(payload.code, code); assert.equal(payload.ok, false); assert.equal(payload.status?.snapshot ?? null, null);
      }
      assert.equal(nativeRows().length, Object.keys(NATIVE_MCP_HTTP_FAILURES).length, 'native POST refusals must not be retried');
    }));
    await check('native_http_status_and_closed_report_failures_must_agree', () => withNativeClient(async client => {
      for (const sample of [
        { status: 409, ok: false, code: 'NATIVE_PERFORMANCE_CONTROL_TIMEOUT' },
        { status: 409, ok: false, code: 'ARBITRARY_NATIVE_FAILURE' },
        { status: 409, ok: true, code: 'NATIVE_PERFORMANCE_BUSY' },
        { status: 200, ok: false, code: 'NATIVE_PERFORMANCE_BUSY' },
      ]) {
        responseStatus = sample.status; responseTransform = report => ({ ...report, ok: sample.ok, code: sample.code });
        const result = await call(client, NATIVE_MCP_FIXTURE_TOOLS[1].name, NATIVE_MCP_IDENTITY);
        assert.equal(result.result?.isError, true);
        assert.match(result.result!.content![0].text!, /NATIVE_PERFORMANCE_RESPONSE_INVALID/u);
      }
      assert.equal(nativeRows().length, 4, 'invalid HTTP outcomes must not retry controls');
    }));
    await check('native_generic_prehandler_denials_cannot_become_native_ack_reports', () => withNativeClient(async client => {
      for (const [code, status] of [['PROJECT_INPUT_INVALID', 400], ['CAPABILITY_NOT_GRANTED', 403]] as const) {
        responseStatus = status; responseTransform = () => ({ ok: false, code, error: 'Private fixture prehandler refusal.' });
        const result = await call(client, NATIVE_MCP_FIXTURE_TOOLS[1].name, NATIVE_MCP_IDENTITY);
        assert.equal(result.result?.isError, true);
        assert.doesNotMatch(result.result!.content![0].text!, /forge\.native-performance\.report\.v1/u);
      }
      assert.equal(nativeRows().length, 2);
    }));
    await check('native_cancellation_during_discovery_prevents_later_http_dispatch', () => withNativeClient(async client => {
      hold = 'discovery';
      const id = send(client, NATIVE_MCP_FIXTURE_TOOLS[1].name, NATIVE_MCP_IDENTITY, 'native-discovery-cancel');
      await waitFor(() => rows.some(row => row.path === '/api/agent/schema'), 'held authenticated discovery');
      cancel(client, id); hold = 'none';
      for (const row of rows) row.release();
      await delay(250);
      assert.equal(nativeRows().length, 0, 'cancelled discovery waiter dispatched a native control afterward');
      assert.equal(replies(client, id).length, 0, 'cancelled request must not produce a reply');
      assert.ok((await client.request('ping')).result, 'unrelated MCP requests survive native cancellation');
    }));
    for (const holdMode of ['native', 'native-body'] as const) {
      await check(`native_cancellation_aborts_owned_${holdMode}_and_fences_late_response`, () => withNativeClient(async client => {
        hold = holdMode;
        const id = send(client, NATIVE_MCP_FIXTURE_TOOLS[1].name, NATIVE_MCP_IDENTITY);
        await waitFor(() => nativeRows().length === 1, 'one held native POST');
        const row = nativeRows()[0]; cancel(client, id);
        await waitFor(() => row.aborted, 'HTTP response closed before completion after caller cancellation');
        row.release(); await delay(200);
        assert.equal(replies(client, id).length, 0, 'late cancelled result cannot reply');
        assert.equal(nativeRows().length, 1, 'cancel/late response cannot retry the POST');
        assert.ok((await client.request('ping')).result);
      }));
    }
    await check('native_unknown_cancellation_does_not_abort_another_request', () => withNativeClient(async client => {
      hold = 'native';
      const id = send(client, NATIVE_MCP_FIXTURE_TOOLS[2].name, NATIVE_MCP_STOP, 'native-owned-stop');
      await waitFor(() => nativeRows().length === 1, 'owned stop HTTP request');
      client.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: {} } })}\n`);
      cancel(client, 'native-foreign-request'); await delay(150);
      assert.equal(nativeRows()[0].aborted, false, 'foreign cancellation took ownership of another request');
      nativeRows()[0].release(); assert.deepEqual(decoded(await responseFor(client, id)), nativeMcpReportFixture('stop'));
    }));
    await check('native_duplicate_inflight_id_cannot_replace_the_original_http_owner', () => withNativeClient(async client => {
      hold = 'native'; const id = 'native-duplicate-id';
      send(client, NATIVE_MCP_FIXTURE_TOOLS[1].name, NATIVE_MCP_IDENTITY, id);
      await waitFor(() => nativeRows().length === 1, 'first duplicate-ID HTTP owner');
      send(client, NATIVE_MCP_FIXTURE_TOOLS[2].name, NATIVE_MCP_STOP, id);
      await waitFor(() => replies(client, id).length === 1, 'duplicate ID refusal');
      assert.ok(replies(client, id)[0].error || replies(client, id)[0].result?.isError, 'duplicate active ID must be rejected');
      assert.equal(nativeRows().length, 1, 'duplicate ID launched a second native operation');
      cancel(client, id); await waitFor(() => nativeRows()[0].aborted, 'original owner remains cancellable');
      nativeRows()[0].release(); await delay(150); assert.equal(replies(client, id).length, 1);
    }));
    await check('native_real_ten_second_deadline_aborts_http_without_success_or_retry', () => withNativeClient(async client => {
      hold = 'discovery'; const started = Date.now();
      const id = send(client, NATIVE_MCP_FIXTURE_TOOLS[1].name, NATIVE_MCP_IDENTITY);
      await waitFor(() => rows.some(row => row.path === '/api/agent/schema'), 'deadline includes held discovery');
      await delay(300); hold = 'native-body';
      for (const row of rows) row.release();
      await waitFor(() => nativeRows().length === 1, 'deadline owns an actual HTTP request');
      const result = await responseFor(client, id, 12500); const elapsed = Date.now() - started;
      assert.ok(elapsed >= 9500 && elapsed < 12500, `native 10000ms control deadline elapsed ${elapsed}ms`);
      assert.equal(result.result?.isError, true, 'transport timeout cannot claim native ACK success');
      assert.match(result.result!.content![0].text!, /NATIVE_PERFORMANCE_TRANSPORT_TIMEOUT/u);
      assert.match(result.result!.content![0].text!, /unknown/iu, 'deadline cannot claim a native cleanup result');
      assert.doesNotMatch(result.result!.content![0].text!, /forge\.native-performance\.report\.v1/u);
      await waitFor(() => nativeRows()[0].aborted, 'deadline retires owned HTTP response');
      nativeRows()[0].release(); await delay(200);
      assert.equal(nativeRows().length, 1, 'timed-out POST was retried'); assert.equal(replies(client, id).length, 1);
    }));
    await check('native_sixteen_request_admission_limit_preserves_each_http_owner', () => withNativeClient(async client => {
      hold = 'native';
      const ids = Array.from({ length: 16 }, (_value, index) => send(client, NATIVE_MCP_FIXTURE_TOOLS[0].name, {}, `native-admission-${index}`));
      await waitFor(() => nativeRows().length === 16, 'sixteen admitted native read requests');
      const overflow = send(client, NATIVE_MCP_FIXTURE_TOOLS[1].name, NATIVE_MCP_IDENTITY, 'native-admission-overflow');
      const refusal = await responseFor(client, overflow);
      assert.equal(refusal.result?.isError, true);
      assert.match(refusal.result!.content![0].text!, /NATIVE_PERFORMANCE_REQUEST_LIMIT/u);
      assert.equal(nativeRows().length, 16, 'seventeenth request must be refused before HTTP');
      for (const id of ids) cancel(client, id);
      await waitFor(() => nativeRows().every(row => row.aborted), 'all sixteen exact HTTP owners cancelled');
      for (const row of nativeRows()) row.release(); await delay(150);
      for (const id of ids) assert.equal(replies(client, id).length, 0);
    }));
    await check('native_cancel_after_completed_ack_never_issues_global_stop', () => withNativeClient(async client => {
      const id = send(client, NATIVE_MCP_FIXTURE_TOOLS[1].name, NATIVE_MCP_IDENTITY);
      decoded(await responseFor(client, id)); cancel(client, id); await delay(150);
      assert.equal(nativeRows().length, 1, 'completed control cancellation must not create a stop request');
      assert.equal(replies(client, id).length, 1); assert.ok((await client.request('ping')).result);
    }));
    await check('native_eof_aborts_owned_http_and_emits_no_late_result', () => withNativeClient(async client => {
      hold = 'native'; const id = send(client, NATIVE_MCP_FIXTURE_TOOLS[1].name, NATIVE_MCP_IDENTITY);
      await waitFor(() => nativeRows().length === 1, 'EOF owns an actual HTTP control');
      client.child.stdin.end();
      await waitFor(() => nativeRows()[0].aborted, 'EOF closes pending native HTTP');
      await waitFor(() => client.child.exitCode !== null, 'EOF clean process exit');
      assert.equal(client.child.exitCode, 0); nativeRows()[0].release();
      assert.equal(replies(client, id).length, 0, 'disposed MCP emitted a native result');
    }));
    await check('native_eof_retires_pending_discovery_without_dispatching_control', () => withNativeClient(async client => {
      hold = 'discovery'; const id = send(client, NATIVE_MCP_FIXTURE_TOOLS[1].name, NATIVE_MCP_IDENTITY);
      await waitFor(() => rows.some(row => row.path === '/api/agent/schema'), 'EOF owns actual discovery');
      client.child.stdin.end();
      await waitFor(() => rows.filter(row => row.path === '/api/agent/schema').every(row => row.aborted), 'EOF aborts discovery HTTP');
      await waitFor(() => client.child.exitCode !== null, 'EOF discovery child exits');
      assert.equal(client.child.exitCode, 0); assert.equal(nativeRows().length, 0); assert.equal(replies(client, id).length, 0);
    }));
  } finally {
    for (const response of responses) response.destroy();
    await stop(nativeServer);
  }
  const passed = checks.filter(row => row.outcome === 'pass').length;
  const failed = checks.filter(row => row.outcome === 'fail').length;
  const blocked = checks.filter(row => row.outcome === 'blocked').length;
  console.log(JSON.stringify({ suite: 'native-performance-mcp', pass: failed === 0 && blocked === 0, passed, failed, blocked, total: checks.length,
    checks, actualMcpChild: true, explicitPrivateHttpFixture: true, productionBrokerProof: false, nativeDeadlineMs: 10000 }));
  if (failed || blocked) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const focus = process.argv[2];
  if (process.argv.length > 3 || focus !== undefined && !['--ai-navigation-selftest', '--md-navigation-selftest', '--native-performance-selftest'].includes(focus)) {
    throw new Error('Expected no arguments or exactly one supported focused MCP selftest flag.');
  }
  if (!focus) await runLegacyMcpCapabilitySelftest();
  for (const fixture of AUTHORED_NAVIGATION_FIXTURES) {
    if (!focus || focus === '--' + fixture.family + '-navigation-selftest') await runAuthoredNavigationMcpSelftest(fixture);
  }
  if (!focus || focus === '--native-performance-selftest') await runNativePerformanceMcpSelftest();
}
