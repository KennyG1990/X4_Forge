/**
 * route-integration.mjs — external HTTP integration gate for the highest-RISK, security-
 * relevant routes (BACKLOG B64-T1, 2026-07-19; audit finding C-TEST-1: 133 routes had no
 * automated coverage beyond 9 e2e specs).
 *
 * Why a SEPARATE harness (not an in-process oracle): auth + agent-key SCOPE can only be
 * exercised by an EXTERNAL client presenting different credentials over HTTP — the existing
 * SELFTESTS run server-side and bypass authMiddleware entirely. This boots an ephemeral
 * server (isolated state/data dirs, a known session token, NO game corpus needed) and asserts
 * the security contract from the outside, then tears the server down by PID tree.
 *
 * Scope (corpus-independent security surface):
 *   - unauthenticated request is refused (401)
 *   - session token has full access; a bogus token is refused
 *   - a READ-scoped agent key: 200 on read GETs, 403 on the run_command exec route (B64-SEC1
 *     regression guard — this makes that one-off live drill PERMANENT), 403 on write POSTs
 *   - a WRITE-scoped key: 200 on exact compile/dry-run routes, 403 on deploy-only routes + key mgmt
 *   - a DEPLOY-scoped key: reaches reviewed deploy/provider handlers but cannot inherit Studio-only authority
 *   - fs/write path containment: a traversal path is rejected; an in-root write is accepted
 * Deploy, validate-with-fixture-schema, and the extension smoke are B64-T1b (need a fixture).
 *
 * Usage:  npm run test:routes    (or: node scripts/route-integration.mjs)
 * Exit 0 ⇔ every assertion passed; exit 1 ⇔ any failed / server never came up.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

function runRequiredBuild() {
  const windowsNpmCli = process.env.npm_execpath || path.join(
    path.dirname(process.execPath),
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  );
  const npmCommand = process.platform === 'win32' ? process.execPath : 'npm';
  const npmArgs = process.platform === 'win32' ? [windowsNpmCli, 'run', 'build'] : ['run', 'build'];
  const result = spawnSync(npmCommand, npmArgs, {
    cwd: process.cwd(),
    shell: false,
    stdio: 'inherit',
  });
  if (result.error) {
    throw new Error(`[route-integration] required npm run build could not start: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const outcome = result.signal ? `signal ${result.signal}` : `exit code ${result.status}`;
    throw new Error(`[route-integration] required npm run build failed with ${outcome}`);
  }
}

async function findFreePort() {
  return await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(error => error ? reject(error) : resolve(port));
    });
  });
}

const PORT = Number(process.env.ROUTE_TEST_PORT || await findFreePort());
const BASE = `http://127.0.0.1:${PORT}`;
const SESSION_TOKEN = 'route-int-selftest-token-' + process.pid;
const CLIENT_ID = `client_route_${process.pid}_${Date.now().toString(36)}`;
const SECOND_CLIENT_ID = `client_route_other_${process.pid}_${Date.now().toString(36)}`;
const routeTestNode = {
  id: 'cue_preview_fixture', type: 'cue', label: 'Preview Cue', xmlTag: 'cue', x: 100, y: 100,
  properties: { name: 'PreviewCue', namespace: 'this', instantiate: 'false' },
};
const routeTestWorkspace = {
  name: 'Preview_Fixture', version: '1.0.0', author: 'Route Test', description: 'Preview constraint fixture',
  nodes: [routeTestNode], links: [], uiWidgets: [],
  uiTheme: { backgroundColor: '#000000', borderColor: '#ffffff', accentColor: '#00ffff', opacity: 1, showIcons: true },
};
const ROUTE_TEST_AI_RESPONSE_CYCLE = [
  JSON.stringify({ name: routeTestWorkspace.name, version: routeTestWorkspace.version, author: routeTestWorkspace.author, description: routeTestWorkspace.description, nodes: routeTestWorkspace.nodes }),
  JSON.stringify({ links: [] }),
  JSON.stringify({ uiWidgets: [], uiTheme: routeTestWorkspace.uiTheme }),
  JSON.stringify(routeTestWorkspace),
  JSON.stringify(routeTestWorkspace),
  JSON.stringify(routeTestWorkspace),
  JSON.stringify({ requirements: [] }),
];
const ROUTE_TEST_AI_RESPONSES = [
  ...ROUTE_TEST_AI_RESPONSE_CYCLE,
  ...ROUTE_TEST_AI_RESPONSE_CYCLE,
  ...ROUTE_TEST_AI_RESPONSE_CYCLE,
  ROUTE_TEST_AI_RESPONSE_CYCLE[0],
];
let WORKSPACE_ID = '';
const tmp = path.join(os.tmpdir(), `x4-route-int-${process.pid}`);
const aiMarkerDir = path.join(tmp, 'ai-markers');
const callerKeyDispatchMarker = path.join(aiMarkerDir, 'caller-key-provider-dispatch.jsonl');
const CALLER_PROVIDER_KEY = 'isolated-route-test-caller-key';
const stateDir = path.join(tmp, 'state');
const dataDir = path.join(tmp, 'data');
const configDir = path.join(tmp, 'config');
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(configDir, { recursive: true });
const LEGACY_UNBOUND_KEY = `x4fk_${'1'.repeat(64)}`;
const EXPIRED_AGENT_KEY = `x4fk_${'2'.repeat(64)}`;
const REVOKED_AGENT_KEY = `x4fk_${'3'.repeat(64)}`;
const agentKeysFile = path.join(dataDir, 'agent-keys.json');
fs.writeFileSync(agentKeysFile, JSON.stringify({
  version: 1,
  keys: [{
    id: 'key_legacy_unbound', label: 'legacy-unbound', scope: 'read',
    tokenHash: crypto.createHash('sha256').update(LEGACY_UNBOUND_KEY).digest('hex'),
    createdAt: Date.now(), expiresAt: null, lastUsedAt: null, useCount: 0, revokedAt: null,
  }, {
    id: 'key_expired_fixture', label: 'expired-fixture', scope: 'read',
    tokenHash: crypto.createHash('sha256').update(EXPIRED_AGENT_KEY).digest('hex'),
    createdAt: Date.now() - 10_000, expiresAt: Date.now() - 1_000, lastUsedAt: null, useCount: 0, revokedAt: null,
  }, {
    id: 'key_revoked_fixture', label: 'revoked-fixture', scope: 'read',
    tokenHash: crypto.createHash('sha256').update(REVOKED_AGENT_KEY).digest('hex'),
    createdAt: Date.now() - 10_000, expiresAt: null, lastUsedAt: null, useCount: 0, revokedAt: Date.now() - 1_000,
  }],
}));
const referenceRoot = path.join(tmp, 'reference');
fs.mkdirSync(path.join(referenceRoot, 'libraries'), { recursive: true });
fs.mkdirSync(path.join(referenceRoot, 'assets', 'units', 'size_s', 'macros'), { recursive: true });
fs.writeFileSync(path.join(referenceRoot, 'libraries', 'factions.xml'), '<factions><faction id="routefixture" name="Route Fixture" tags="economic"/></factions>');
fs.writeFileSync(path.join(referenceRoot, 'libraries', 'wares.xml'), '<wares><ware id="routeware" name="Route Ware" group="test" tags="economy"/></wares>');
fs.writeFileSync(
  path.join(referenceRoot, 'assets', 'units', 'size_s', 'macros', 'route_ship_macro.xml'),
  '<macros><macro name="route_ship_macro" class="ship_s"><properties><hull max="1000"/></properties></macro></macros>',
);
fs.writeFileSync(
  path.join(referenceRoot, 'libraries', 'scriptproperties.xml'),
  '<scriptproperties>'
  + '<datatype name="faction"><property name="id" result="ID" type="string"/></datatype>'
  + '<datatype name="container"><property name="cargo" result="Cargo" type="containercargolist"/></datatype>'
  + '<datatype name="storagemodule"><property name="cargo" result="Cargo" type="modulecargolist"/></datatype>'
  + '<datatype name="containercargolist">'
  + '<property name="free.all" result="Total free cargo" type="largeint"/>'
  + '<property name="free.solid" result="Free solid cargo" type="largeint"/>'
  + '<property name="free.{$tag}" result="Free tagged cargo" type="largeint"/>'
  + '</datatype>'
  + '<datatype name="modulecargolist"><property name="free" result="Total free cargo" type="integer"/></datatype>'
  + '</scriptproperties>',
);
const gameRoot = path.join(tmp, 'X4 Foundations');
const liveExtensions = path.join(gameRoot, 'extensions');
const safeWorkspace = path.join(tmp, 'X4ForgeMods');
fs.mkdirSync(liveExtensions, { recursive: true });
fs.mkdirSync(safeWorkspace, { recursive: true });
fs.writeFileSync(path.join(gameRoot, 'X4.exe'), 'fixture');
const runtimeInstalledExtension = path.join(liveExtensions, 'x4_ai_influence');
fs.mkdirSync(runtimeInstalledExtension, { recursive: true });
fs.writeFileSync(path.join(runtimeInstalledExtension, 'content.xml'), '<content id="x4_ai_influence" name="Ai Influence" version="1.0.0"/>');
// Runtime-debugger route assertions must select only this empty ephemeral log, never a
// developer's real X4 profile/debuglog discovered through the inherited user environment.
fs.writeFileSync(path.join(gameRoot, 'debuglog.txt'), '');
// The runtime adapter chooses the newest discovered log unless an explicit preference
// exists at startup. Pin this fixture rather than racing a running game's timestamps.
fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ x4LogPath: path.join(gameRoot, 'debuglog.txt') }));

const checks = [];
const ok = (name, pass, detail) => { checks.push({ name, pass: !!pass, detail }); console.log(`${pass ? '  ok  ' : ' FAIL '}${name}${detail ? `  [${detail}]` : ''}`); };

function isProjectInputRefusal(response) {
  return response.status === 400
    && response.json?.code === 'PROJECT_INPUT_INVALID'
    && response.json?.category === 'request-invalid'
    && response.json?.ok === false && response.json?.success === false
    && response.json?.modId === null && response.json?.sourceHash === null
    && response.json?.sourceHashScope === 'unresolved';
}

function schemaErrors(schema, value, at = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return [`${at}: schema is missing`];
  const branches = Array.isArray(schema.anyOf) ? schema.anyOf : [];
  if (branches.length && !branches.some(branch => schemaErrors(branch, value, at).length === 0)) {
    errors.push(`${at}: no anyOf branch matched`);
  }
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  const matches = type => type === 'object'
    ? value !== null && typeof value === 'object' && !Array.isArray(value)
    : type === 'array' ? Array.isArray(value)
      : type === 'number' ? typeof value === 'number' && Number.isFinite(value)
        : type === 'integer' ? Number.isInteger(value)
          : type === 'null' ? value === null
            : typeof value === type;
  if (types.length && !types.some(matches)) {
    errors.push(`${at}: expected ${types.join('|')}`);
    return errors;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) {
    errors.push(`${at}: value is outside enum`);
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const properties = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? schema.properties : {};
    for (const key of schema.required || []) {
      if (!Object.hasOwn(value, key)) errors.push(`${at}.${key}: required`);
    }
    for (const [key, child] of Object.entries(properties)) {
      if (Object.hasOwn(value, key)) errors.push(...schemaErrors(child, value[key], `${at}.${key}`));
    }
    const unknown = Object.keys(value).filter(key => !Object.hasOwn(properties, key));
    if (schema.additionalProperties === false) {
      for (const key of unknown) errors.push(`${at}.${key}: undeclared`);
    } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      for (const key of unknown) errors.push(...schemaErrors(schema.additionalProperties, value[key], `${at}.${key}`));
    }
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, index) => errors.push(...schemaErrors(schema.items, item, `${at}[${index}]`)));
  }
  return errors;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const workspaceReceiptContentFields = [
  'name', 'version', 'author', 'description', 'nodes', 'links', 'uiWidgets', 'aiScripts',
  'wares', 'jobs', 'tFiles', 'xmlPatches', 'customLua', 'compileSettings', 'dependencies',
  'passthroughFiles', 'originalFiles', 'sourceStamp', 'integrationContract', 'mdFileStem',
];

function sha256Stable(value) {
  return crypto.createHash('sha256').update(stableStringify(value), 'utf8').digest('hex');
}

function workspaceReceiptHashes(workspace) {
  const content = {};
  for (const field of workspaceReceiptContentFields) {
    if (Object.prototype.hasOwnProperty.call(workspace || {}, field)) content[field] = workspace[field];
  }
  return {
    workspace: sha256Stable(content),
    snapshot: sha256Stable(workspace),
  };
}

function actionReceiptFiles() {
  const root = path.join(dataDir, 'action-receipts');
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).filter(name => /^ar_[a-f0-9]{64}\.json$/.test(name)).sort();
}

function reopenPersistedActionReceipt(projection) {
  try {
    const id = String(projection?.id || '');
    if (!/^ar_[a-f0-9]{64}$/.test(id)) return { ok: false, code: 'projection_id_invalid' };
    const file = path.join(dataDir, 'action-receipts', `${id}.json`);
    if (!fs.existsSync(file)) return { ok: false, code: 'receipt_missing' };
    const raw = fs.readFileSync(file, 'utf8');
    const record = JSON.parse(raw);
    const withoutHash = { ...record };
    delete withoutHash.hash;
    return {
      ok: true,
      raw,
      record,
      canonical: raw === stableStringify(record),
      computedHash: sha256Stable(withoutHash),
      projectionMatches: record.id === projection.id
        && record.hash === projection.hash
        && record.status === projection.status,
    };
  } catch (error) {
    return { ok: false, code: error && typeof error === 'object' && 'code' in error ? String(error.code) : 'receipt_read_failed' };
  }
}

function workspaceStateFingerprint(response) {
  return stableStringify({
    version: response?.json?.version,
    workspaceHash: response?.json?.workspaceHash,
    snapshotHash: response?.json?.snapshotHash,
    workspace: response?.json?.workspace,
  });
}

const routeOwners = new Set();

function requireVacantRoutePort(port) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || [3000, 3001].includes(port)) {
    throw new Error('Invalid private route test port.');
  }
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', () => probe.close(error => error ? reject(error) : resolve()));
  });
}

function launchRouteServer(port, args, options) {
  const processHandle = spawn(process.execPath, args, options);
  const owner = { processHandle, port, output: '', bound: false, error: false };
  routeOwners.add(owner);
  const bindMessage = 'X4 Forge Dev Server running on http://127.0.0.1:' + port + '\n';
  let stdoutTail = '';
  processHandle.stdout.setEncoding('utf8');
  processHandle.stdout.on('data', text => {
    stdoutTail = (stdoutTail + text).replace(/\r\n/g, '\n').slice(-8192);
    if (stdoutTail.includes(bindMessage)) owner.bound = true;
    owner.output += text;
  });
  processHandle.stderr.setEncoding('utf8');
  processHandle.stderr.on('data', text => { owner.output += text; });
  processHandle.on('error', () => { owner.error = true; });
  return owner;
}

function hasExited(handle) {
  return handle.exitCode !== null || handle.signalCode !== null;
}

async function awaitOwnedRouteListener(owner, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (!owner.bound && !owner.error && !hasExited(owner.processHandle) && performance.now() < deadline) {
    await sleep(25);
  }
  return owner.bound && !owner.error && !hasExited(owner.processHandle);
}

async function retireOwnedRouteServer(owner) {
  if (!routeOwners.has(owner)) return;
  const { processHandle, port } = owner;
  if (processHandle.pid && !hasExited(processHandle)) {
    const exited = once(processHandle, 'exit', { signal: AbortSignal.timeout(5000) });
    processHandle.kill();
    await exited;
  }
  await requireVacantRoutePort(port);
  routeOwners.delete(owner);
}

/* global Buffer, URLSearchParams, console, fetch, process, setTimeout */
/**
 * Request options: `operationId` is the caller-owned control seam for mutation
 * requests. Omit it for a fresh strong-random ID, pass a string to preserve an
 * exact valid or malformed value (including replay IDs), or pass `null` to
 * deliberately omit the operation header. An explicit
 * `options.headers['x-forge-operation-id']` is always preserved exactly and
 * takes precedence over this convenience option. On reads, `operationId` is
 * ignored and an already supplied operation header is left untouched.
 */
async function req(method, urlPath, token, body, options = {}) {
  const headers = { ...(options.headers || {}) };
  const hasExplicitOperationHeader = Object.keys(headers)
    .some(key => key.toLowerCase() === 'x-forge-operation-id');
  const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(method).toUpperCase());
  if (!hasExplicitOperationHeader && isMutation && options.operationId !== null) {
    headers['x-forge-operation-id'] = options.operationId ?? `forge_op_${crypto.randomBytes(16).toString('hex')}`;
  }
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const workspaceId = Object.prototype.hasOwnProperty.call(options, 'workspaceId') ? options.workspaceId : WORKSPACE_ID;
  if (token && workspaceId) headers['x-workspace-id'] = workspaceId;
  if (token === SESSION_TOKEN) headers['x-client-id'] = options.clientId || CLIENT_ID;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  try {
    const res = await fetch(BASE + urlPath, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const raw = await res.text();
    let json = null; try { json = JSON.parse(raw); } catch { /* non-json */ }
    return { status: res.status, json, raw, headers: Object.fromEntries(res.headers.entries()) };
  } catch (e) {
    return { status: 0, json: null, error: String(e) };
  }
}

function regularTreeHash(root) {
  const digest = crypto.createHash('sha256');
  const walk = (dir, relativeDir = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        digest.update(`D\0${relative}\0`);
        walk(absolute, relative);
      } else if (entry.isFile()) {
        const bytes = fs.readFileSync(absolute);
        digest.update(`F\0${relative}\0${bytes.length}\0`);
        digest.update(crypto.createHash('sha256').update(bytes).digest());
        digest.update('\0');
      }
    }
  };
  walk(root);
  return digest.digest('hex');
}

let child;
async function main() {
  await requireVacantRoutePort(PORT);
  // Production assertions must always use bytes emitted by this invocation.
  // Keep the build synchronous so no route server can start before it passes.
  runRequiredBuild();

  const duplicateHook = path.join(process.cwd(), 'tests', 'fixtures', 'deploy-late-duplicate.cjs');
  const lateDuplicateTrigger = path.join(tmp, 'late-duplicate.trigger');
  await requireVacantRoutePort(PORT);
  child = launchRouteServer(PORT, ['--import', 'tsx', 'server.ts'], {
    cwd: process.cwd(),
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PORT: String(PORT),
      NODE_ENV: 'development',
      DISABLE_HMR: 'true',
      NODE_OPTIONS: [process.env.NODE_OPTIONS, '--require', JSON.stringify(duplicateHook)].filter(Boolean).join(' '),
      FORGE_ALLOW_RUN_COMMAND: 'true',
      STUDIO_API_TOKEN: SESSION_TOKEN,
      X4_STATE_DIR: stateDir,
      X4_SOURCE_COORDINATION_DIR: path.join(stateDir, 'source-coordination'),
      X4_DATA_DIR: dataDir,
      X4_CONFIG_DIR: configDir,
      X4_GAME_PATH: gameRoot,
      X4_REFERENCE_ROOT: referenceRoot,
      X4FORGE_DISCOVERY_DIR: path.join(tmp, 'discovery'),
      FORGE_TIMEOUT_DRILL_MS: '300',
      FORGE_TIMEOUT_DRILL_RESPONSE_MS: '100',
      FORGE_ROUTE_TEST_MODE: '1',
      FORGE_ROUTE_TEST_ROOT: tmp,
      FORGE_QA_DUPLICATE_TARGET: path.join(liveExtensions, 'stale_probe_mod'),
      FORGE_QA_DUPLICATE_TRIGGER: lateDuplicateTrigger,
      FORGE_QA_DUPLICATE_MOD: 'stale_probe_mod',
      FORGE_ROUTE_TEST_AI_RESPONSES: JSON.stringify(ROUTE_TEST_AI_RESPONSES),
      FORGE_ROUTE_TEST_AI_DELAY_MS: '400',
      FORGE_ROUTE_TEST_AI_MARKER_DIR: aiMarkerDir,
      FORGE_ROUTE_TEST_RESPONSE_TIMEOUT_MS: '100',
    },
  });
  if (!await awaitOwnedRouteListener(child, 20_000)) {
    ok('server_came_up', false, child.output.slice(-400));
    return;
  }
  ok('server_came_up', true);

  // --- auth basics ---
  const noToken = await req('GET', '/api/agent/workspace', null);
  ok('no_token_401', noToken.status === 401);
  ok('failure_envelope_covers_auth', noToken.json?.success === false && noToken.json?.status === 'FAILED' && noToken.json?.code === 'API_UNAUTHORIZED' && typeof noToken.json?.error === 'string' && Array.isArray(noToken.json?.failedStages), JSON.stringify(noToken.json));
  ok('bogus_token_401', (await req('GET', '/api/agent/workspace', 'not-a-real-token')).status === 401);
  const bootstrap = await req('POST', '/api/agent/workspaces/bootstrap', SESSION_TOKEN, { clientId: CLIENT_ID });
  WORKSPACE_ID = String(bootstrap.json?.workspaceId || '');
  ok('workspace_bootstrap_returns_immutable_id', bootstrap.status === 200 && /^ws_[a-f0-9]{24}$/i.test(WORKSPACE_ID), JSON.stringify(bootstrap.json || {}));
  const workspaceSuccess = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  ok('session_token_200_workspace', workspaceSuccess.status === 200);
  ok('workspace_bootstrap_returns_matching_snapshot_digest',
    typeof bootstrap.json?.snapshotHash === 'string' && bootstrap.json.snapshotHash.length > 0
      && bootstrap.json.snapshotHash === workspaceSuccess.json?.snapshotHash,
    JSON.stringify({ bootstrap: bootstrap.json?.snapshotHash, read: workspaceSuccess.json?.snapshotHash }));
  ok('success_object_shape_is_not_enveloped', !Object.prototype.hasOwnProperty.call(workspaceSuccess.json || {}, 'failedStages') && !Object.prototype.hasOwnProperty.call(workspaceSuccess.json || {}, 'code'), JSON.stringify(workspaceSuccess.json || {}));

  // ADR-F5: two same-name workspaces and two tabs are independent authorities.
  const secondCreateOperationId = 'forge_op_w3b1_workspace_create_proof';
  const secondCreateDescriptionMarker = 'W3B1_CREATE_RAW_DESCRIPTION_MARKER';
  const secondCreateOrigin = `studio:create:${SECOND_CLIENT_ID}`;
  const secondCreateBody = {
    clientId: SECOND_CLIENT_ID,
    workspace: {
      ...workspaceSuccess.json.workspace,
      name: workspaceSuccess.json.workspace.name,
      description: secondCreateDescriptionMarker,
      contentId: 'x4_ai_influence',
      sourceFolder: path.join(safeWorkspace, 'x4_ailive'),
      nodes: [],
    },
  };
  const secondCreateListBeforeInvalid = await req('GET', '/api/agent/workspaces', SESSION_TOKEN);
  const secondCreateCountBeforeInvalid = secondCreateListBeforeInvalid.json?.workspaces?.length;
  const secondCreateReceiptFilesBeforeInvalid = actionReceiptFiles();

  const secondCreateMissingOperation = await req(
    'POST',
    '/api/agent/workspaces',
    SESSION_TOKEN,
    secondCreateBody,
    { clientId: SECOND_CLIENT_ID, operationId: null },
  );
  const secondCreateListAfterMissingOperation = await req('GET', '/api/agent/workspaces', SESSION_TOKEN);
  ok('workspace_create_missing_operation_id_refused_before_receipt',
    secondCreateMissingOperation.status === 400
      && secondCreateMissingOperation.json?.code === 'ACTION_RECEIPT_OPERATION_ID_INVALID'
      && secondCreateListAfterMissingOperation.json?.workspaces?.length === secondCreateCountBeforeInvalid
      && stableStringify(actionReceiptFiles()) === stableStringify(secondCreateReceiptFilesBeforeInvalid),
    `status=${secondCreateMissingOperation.status} code=${secondCreateMissingOperation.json?.code}`);

  const secondCreateMalformedOperation = await req(
    'POST',
    '/api/agent/workspaces',
    SESSION_TOKEN,
    secondCreateBody,
    { clientId: SECOND_CLIENT_ID, operationId: 'forge/op/malformed' },
  );
  const secondCreateListAfterMalformedOperation = await req('GET', '/api/agent/workspaces', SESSION_TOKEN);
  ok('workspace_create_malformed_operation_id_refused_before_receipt',
    secondCreateMalformedOperation.status === 400
      && secondCreateMalformedOperation.json?.code === 'ACTION_RECEIPT_OPERATION_ID_INVALID'
      && secondCreateListAfterMalformedOperation.json?.workspaces?.length === secondCreateCountBeforeInvalid
      && stableStringify(actionReceiptFiles()) === stableStringify(secondCreateReceiptFilesBeforeInvalid),
    `status=${secondCreateMalformedOperation.status} code=${secondCreateMalformedOperation.json?.code}`);

  const secondCreateReceiptFilesBeforeValid = actionReceiptFiles();
  const secondCreate = await req(
    'POST',
    '/api/agent/workspaces',
    SESSION_TOKEN,
    secondCreateBody,
    { clientId: SECOND_CLIENT_ID, operationId: secondCreateOperationId },
  );
  const SECOND_WORKSPACE_ID = String(secondCreate.json?.workspaceId || '');
  const secondCreateProjection = secondCreate.json?.receipt;
  const secondCreateListAfterValid = await req('GET', '/api/agent/workspaces', SESSION_TOKEN);
  ok('workspace_create_returns_committed_receipt_projection',
    secondCreate.status === 201
      && secondCreate.json?.replayed === false
      && /^ws_[a-f0-9]{24}$/i.test(SECOND_WORKSPACE_ID)
      && SECOND_WORKSPACE_ID !== WORKSPACE_ID
      && secondCreateProjection?.status === 'committed'
      && /^[a-f0-9]{64}$/.test(String(secondCreateProjection?.hash || ''))
      && Object.keys(secondCreateProjection || {}).sort().join(',') === 'hash,id,status'
      && secondCreateListAfterValid.json?.workspaces?.length === secondCreateCountBeforeInvalid + 1
      && actionReceiptFiles().length === secondCreateReceiptFilesBeforeValid.length + 1,
    `status=${secondCreate.status} replayed=${secondCreate.json?.replayed} receipt=${secondCreateProjection?.status}`);
  ok('same_name_workspace_gets_distinct_immutable_id', secondCreate.status === 201 && /^ws_[a-f0-9]{24}$/i.test(SECOND_WORKSPACE_ID) && SECOND_WORKSPACE_ID !== WORKSPACE_ID && secondCreate.json?.workspace?.name === workspaceSuccess.json?.workspace?.name, JSON.stringify({ first: WORKSPACE_ID, second: SECOND_WORKSPACE_ID }));

  const secondCreateReceiptEvidence = reopenPersistedActionReceipt(secondCreateProjection);
  const secondCreateReceipt = secondCreateReceiptEvidence.ok ? secondCreateReceiptEvidence.record : undefined;
  ok('workspace_create_persisted_receipt_is_canonical_and_hash_verified',
    secondCreateReceiptEvidence.ok
      && secondCreateReceiptEvidence.canonical === true
      && secondCreateReceiptEvidence.computedHash === secondCreateReceipt?.hash
      && secondCreateReceiptEvidence.projectionMatches === true,
    `reopened=${secondCreateReceiptEvidence.ok} canonical=${secondCreateReceiptEvidence.canonical === true}`);
  ok('workspace_create_persisted_receipt_has_exact_studio_identity',
    secondCreateReceipt?.schema === 'forge.action-receipt.v1'
      && secondCreateReceipt?.status === 'committed'
      && secondCreateReceipt?.actor?.kind === 'human'
      && secondCreateReceipt?.actor?.id === 'studio'
      && secondCreateReceipt?.client?.channel === 'studio'
      && secondCreateReceipt?.client?.id === SECOND_CLIENT_ID
      && secondCreateReceipt?.client?.version === '2026-07-30.agent.v4'
      && secondCreateReceipt?.authority?.scope === 'global'
      && secondCreateReceipt?.authority?.operationId === secondCreateOperationId
      && secondCreateReceipt?.authority?.requestScope === 'workspace-registry',
    `scope=${secondCreateReceipt?.authority?.scope} status=${secondCreateReceipt?.status}`);
  const secondCreateBeforeResource = secondCreateReceipt?.authority?.resources?.[0];
  const secondCreateAfterResource = secondCreateReceipt?.after?.resources?.[0];
  ok('workspace_create_persisted_receipt_has_truthful_registry_resource_and_after',
    secondCreateReceipt?.authority?.resources?.length === 1
      && secondCreateBeforeResource?.role === 'data'
      && secondCreateBeforeResource?.root === 'workspace-registry'
      && secondCreateBeforeResource?.relativePath === 'registry'
      && /^[a-f0-9]{64}$/.test(String(secondCreateBeforeResource?.beforeHash || ''))
      && secondCreateReceipt?.after?.outcome === 'applied'
      && secondCreateReceipt?.after?.code === `workspace_created_${SECOND_WORKSPACE_ID}`
      && secondCreateReceipt?.after?.resources?.length === 1
      && secondCreateAfterResource?.role === 'data'
      && secondCreateAfterResource?.root === 'workspace-registry'
      && secondCreateAfterResource?.relativePath === 'registry'
      && /^[a-f0-9]{64}$/.test(String(secondCreateAfterResource?.hash || '')),
    `before=${secondCreateReceipt?.authority?.resources?.length} after=${secondCreateReceipt?.after?.resources?.length} outcome=${secondCreateReceipt?.after?.outcome}`);

  const secondCreatePersistedBytes = secondCreateReceiptEvidence.ok ? secondCreateReceiptEvidence.raw : '';
  const secondCreateProjectionBytes = stableStringify(secondCreateProjection || null);
  ok('workspace_create_response_preserves_requested_description_and_origin',
    secondCreate.json?.workspace?.description === secondCreateDescriptionMarker
      && secondCreate.json?.origin === secondCreateOrigin);
  const secondCreateEvidenceBytes = `${secondCreatePersistedBytes}\n${secondCreateProjectionBytes}`;
  const encodedRouteTmp = JSON.stringify(tmp).slice(1, -1);
  ok('workspace_create_receipt_evidence_leaks_no_raw_material_or_credentials',
    !secondCreateEvidenceBytes.includes(secondCreateDescriptionMarker)
      && !secondCreateEvidenceBytes.includes(secondCreateOrigin)
      && !secondCreateEvidenceBytes.includes(tmp)
      && !secondCreateEvidenceBytes.includes(tmp.replaceAll('\\', '/'))
      && !secondCreateEvidenceBytes.includes(encodedRouteTmp)
      && !/tokenHash/i.test(secondCreateEvidenceBytes)
      && !/Authorization/i.test(secondCreateEvidenceBytes)
      && !/x4fk_/i.test(secondCreateEvidenceBytes));
  const secondCreateExactReplayListBefore = await req('GET', '/api/agent/workspaces', SESSION_TOKEN);
  const secondCreateExactReplayCountBefore = secondCreateExactReplayListBefore.json?.workspaces?.length;
  const secondCreateExactReplayReceiptFilesBefore = stableStringify(actionReceiptFiles());
  const secondCreateExactReplay = await req(
    'POST',
    '/api/agent/workspaces',
    SESSION_TOKEN,
    secondCreateBody,
    { clientId: SECOND_CLIENT_ID, operationId: secondCreateOperationId },
  );
  ok('workspace_create_exact_replay_returns_same_record_and_projection',
    secondCreateExactReplay.status === 200
      && secondCreateExactReplay.json?.replayed === true
      && secondCreateExactReplay.json?.workspaceId === SECOND_WORKSPACE_ID
      && secondCreateExactReplay.json?.workspace?.description === secondCreateDescriptionMarker
      && secondCreateExactReplay.json?.origin === secondCreateOrigin
      && stableStringify(secondCreateExactReplay.json?.receipt) === stableStringify(secondCreateProjection),
    `status=${secondCreateExactReplay.status} replayed=${secondCreateExactReplay.json?.replayed}`);
  const secondCreateExactReplayListAfter = await req('GET', '/api/agent/workspaces', SESSION_TOKEN);
  ok('workspace_create_exact_replay_does_not_mutate',
    secondCreateExactReplayListAfter.json?.workspaces?.length === secondCreateExactReplayCountBefore
      && stableStringify(actionReceiptFiles()) === secondCreateExactReplayReceiptFilesBefore,
    `count=${secondCreateExactReplayListAfter.json?.workspaces?.length}`);
  const secondCreateChangedDescription = 'W3B1_CREATE_CHANGED_FACTS_DUPLICATE_DESCRIPTION';
  const secondCreateChangedBody = {
    ...secondCreateBody,
    workspace: {
      ...secondCreateBody.workspace,
      description: secondCreateChangedDescription,
    },
  };
  const secondCreateChangedFactsListBefore = await req('GET', '/api/agent/workspaces', SESSION_TOKEN);
  const secondCreateChangedFactsCountBefore = secondCreateChangedFactsListBefore.json?.workspaces?.length;
  const secondCreateChangedFactsReceiptFilesBefore = stableStringify(actionReceiptFiles());
  const secondCreateChangedFactsConflict = await req(
    'POST',
    '/api/agent/workspaces',
    SESSION_TOKEN,
    secondCreateChangedBody,
    { clientId: SECOND_CLIENT_ID, operationId: secondCreateOperationId },
  );
  ok('workspace_create_changed_facts_same_identity_conflict',
    secondCreateChangedFactsConflict.status === 409
      && secondCreateChangedFactsConflict.json?.success === false
      && secondCreateChangedFactsConflict.json?.status === 'FAILED'
      && secondCreateChangedFactsConflict.json?.code === 'ACTION_RECEIPT_DUPLICATE_CONFLICT'
      && !Object.prototype.hasOwnProperty.call(secondCreateChangedFactsConflict.json || {}, 'receipt'),
    `status=${secondCreateChangedFactsConflict.status} code=${secondCreateChangedFactsConflict.json?.code}`);
  const secondCreateChangedFactsListAfter = await req('GET', '/api/agent/workspaces', SESSION_TOKEN);
  ok('workspace_create_changed_facts_conflict_does_not_mutate',
    secondCreateChangedFactsListAfter.json?.workspaces?.length === secondCreateChangedFactsCountBefore
      && stableStringify(actionReceiptFiles()) === secondCreateChangedFactsReceiptFilesBefore,
    `count=${secondCreateChangedFactsListAfter.json?.workspaces?.length}`);
  const secondCreateChangedFactsFailureText = String(secondCreateChangedFactsConflict.raw || '');
  const secondCreateChangedFactsFailureRedacted =
    !secondCreateChangedFactsFailureText.includes(secondCreateChangedDescription)
      && !secondCreateChangedFactsFailureText.includes(secondCreateOrigin)
      && !secondCreateChangedFactsFailureText.includes(tmp)
      && !secondCreateChangedFactsFailureText.includes(tmp.replaceAll('\\', '/'))
      && !secondCreateChangedFactsFailureText.includes(JSON.stringify(tmp).slice(1, -1))
      && !/tokenHash/i.test(secondCreateChangedFactsFailureText)
      && !/Authorization/i.test(secondCreateChangedFactsFailureText)
      && !/x4fk_/i.test(secondCreateChangedFactsFailureText);
  ok('workspace_create_changed_facts_failure_is_redacted',
    secondCreateChangedFactsFailureRedacted,
    `redacted=${secondCreateChangedFactsFailureRedacted}`);
  const distinctStudioCreateOrigin = `studio:create:${CLIENT_ID}`;
  const distinctStudioListBefore = await req('GET', '/api/agent/workspaces', SESSION_TOKEN);
  const distinctStudioCountBefore = distinctStudioListBefore.json?.workspaces?.length;
  const distinctStudioReceiptFilesBefore = actionReceiptFiles();
  const distinctStudioCreate = await req(
    'POST',
    '/api/agent/workspaces',
    SESSION_TOKEN,
    { clientId: CLIENT_ID, workspace: secondCreateBody.workspace },
    { clientId: CLIENT_ID, operationId: secondCreateOperationId },
  );
  const distinctStudioWorkspaceId = String(distinctStudioCreate.json?.workspaceId || '');
  const distinctStudioProjection = distinctStudioCreate.json?.receipt;
  ok('workspace_create_distinct_studio_client_creates_new_identity',
    distinctStudioCreate.status === 201
      && distinctStudioCreate.json?.replayed === false
      && /^ws_[a-f0-9]{24}$/i.test(distinctStudioWorkspaceId)
      && distinctStudioWorkspaceId !== WORKSPACE_ID
      && distinctStudioWorkspaceId !== SECOND_WORKSPACE_ID
      && distinctStudioProjection?.status === 'committed'
      && /^[a-f0-9]{64}$/.test(String(distinctStudioProjection?.hash || ''))
      && distinctStudioProjection?.id !== secondCreateProjection?.id
      && distinctStudioCreate.json?.workspace?.description === secondCreateDescriptionMarker
      && distinctStudioCreate.json?.origin === distinctStudioCreateOrigin,
    `status=${distinctStudioCreate.status} replayed=${distinctStudioCreate.json?.replayed}`);
  const distinctStudioReceiptEvidence = reopenPersistedActionReceipt(distinctStudioProjection);
  const distinctStudioReceipt = distinctStudioReceiptEvidence.ok ? distinctStudioReceiptEvidence.record : undefined;
  ok('workspace_create_distinct_studio_client_persists_canonical_receipt',
    distinctStudioReceiptEvidence.ok
      && distinctStudioReceiptEvidence.canonical === true
      && distinctStudioReceiptEvidence.projectionMatches === true
      && distinctStudioReceipt?.status === 'committed'
      && distinctStudioReceipt?.actor?.kind === 'human'
      && distinctStudioReceipt?.actor?.id === 'studio'
      && distinctStudioReceipt?.client?.channel === 'studio'
      && distinctStudioReceipt?.client?.id === CLIENT_ID
      && distinctStudioReceipt?.client?.version === secondCreateReceipt?.client?.version
      && distinctStudioReceipt?.authority?.scope === 'global'
      && distinctStudioReceipt?.authority?.operationId === secondCreateOperationId
      && distinctStudioReceipt?.authority?.operationId === secondCreateReceipt?.authority?.operationId
      && distinctStudioReceipt?.authority?.requestScope === secondCreateReceipt?.authority?.requestScope,
    `reopened=${distinctStudioReceiptEvidence.ok} status=${distinctStudioReceipt?.status}`);
  const distinctStudioListAfter = await req('GET', '/api/agent/workspaces', SESSION_TOKEN);
  ok('workspace_create_distinct_studio_client_increases_registry_and_receipts',
    distinctStudioListAfter.json?.workspaces?.length === distinctStudioCountBefore + 1
      && actionReceiptFiles().length === distinctStudioReceiptFilesBefore.length + 1,
    `count=${distinctStudioListAfter.json?.workspaces?.length}`);
  const distinctStudioReceiptEvidenceBytes = `${distinctStudioReceiptEvidence.ok ? distinctStudioReceiptEvidence.raw : ''}\n${stableStringify(distinctStudioProjection || null)}`;
  const distinctStudioReceiptEvidenceRedacted =
    !distinctStudioReceiptEvidenceBytes.includes(secondCreateDescriptionMarker)
      && !distinctStudioReceiptEvidenceBytes.includes(distinctStudioCreateOrigin)
      && !distinctStudioReceiptEvidenceBytes.includes(tmp)
      && !distinctStudioReceiptEvidenceBytes.includes(tmp.replaceAll('\\', '/'))
      && !distinctStudioReceiptEvidenceBytes.includes(JSON.stringify(tmp).slice(1, -1))
      && !/tokenHash/i.test(distinctStudioReceiptEvidenceBytes)
      && !/Authorization/i.test(distinctStudioReceiptEvidenceBytes)
      && !/x4fk_/i.test(distinctStudioReceiptEvidenceBytes);
  ok('workspace_create_distinct_studio_client_receipt_evidence_is_redacted',
    distinctStudioReceiptEvidenceRedacted,
    `redacted=${distinctStudioReceiptEvidenceRedacted}`);
  const firstBeforeIsolation = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const secondBeforeIsolation = await req('GET', '/api/agent/workspace', SESSION_TOKEN, undefined, { workspaceId: SECOND_WORKSPACE_ID, clientId: SECOND_CLIENT_ID });
  const [firstWrite, secondWrite] = await Promise.all([
    req('POST', '/api/agent/workspace', SESSION_TOKEN, { workspace: { ...firstBeforeIsolation.json.workspace, description: 'first tab isolated' }, expectedHead: firstBeforeIsolation.json.workspaceHash, expectedSnapshotHash: firstBeforeIsolation.json.snapshotHash }),
    req('POST', '/api/agent/workspace', SESSION_TOKEN, { workspace: { ...secondBeforeIsolation.json.workspace, description: 'second tab isolated' }, expectedHead: secondBeforeIsolation.json.workspaceHash, expectedSnapshotHash: secondBeforeIsolation.json.snapshotHash }, { workspaceId: SECOND_WORKSPACE_ID, clientId: SECOND_CLIENT_ID }),
  ]);
  ok('concurrent_different_workspace_cas_both_succeed', firstWrite.status === 200 && secondWrite.status === 200 && firstWrite.json?.workspaceId === WORKSPACE_ID && secondWrite.json?.workspaceId === SECOND_WORKSPACE_ID);
  const firstAfterIsolation = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const secondAfterIsolation = await req('GET', '/api/agent/workspace', SESSION_TOKEN, undefined, { workspaceId: SECOND_WORKSPACE_ID, clientId: SECOND_CLIENT_ID });
  ok('workspace_reads_do_not_cross', firstAfterIsolation.json?.workspace?.description === 'first tab isolated' && secondAfterIsolation.json?.workspace?.description === 'second tab isolated');
  const firstCompile = await req('POST', '/api/agent/compile', SESSION_TOKEN, {}, {
    headers: { 'x-forge-retain-validation': '1' },
  });
  const firstCompileResultId = encodeURIComponent(firstCompile.json?.validationResult?.id || 'missing');
  const firstCompileResult = await req('GET', `/api/agent/compile/result?id=${firstCompileResultId}`, SESSION_TOKEN);
  const firstCompileLegacyResult = await req('GET', `/api/agent/compile/result/${firstCompileResultId}`, SESSION_TOKEN);
  const invalidCompileResultQuery = await req('GET', `/api/agent/compile/result?id=${firstCompileResultId}&unexpected=1`, SESSION_TOKEN);
  ok('compile_result_query_and_legacy_path_agree_and_reject_unknown_query',
    firstCompileResult.status === 200 && firstCompileLegacyResult.status === 200
    && firstCompileResult.raw === firstCompileLegacyResult.raw
    && invalidCompileResultQuery.status === 400 && invalidCompileResultQuery.json?.code === 'CAPABILITY_INPUT_INVALID',
    `query=${firstCompileResult.status} legacy=${firstCompileLegacyResult.status} bad=${invalidCompileResultQuery.status}`);
  const secondCompile = await req('POST', '/api/agent/compile', SESSION_TOKEN, {}, { workspaceId: SECOND_WORKSPACE_ID, clientId: SECOND_CLIENT_ID });
  ok('workspace_compile_echoes_independent_authority', firstCompile.json?.workspaceId === WORKSPACE_ID && secondCompile.json?.workspaceId === SECOND_WORKSPACE_ID);
  ok('stateful_route_missing_identity_fails_named', (await req('GET', '/api/agent/workspace', SESSION_TOKEN, undefined, { workspaceId: '' })).json?.code === 'WORKSPACE_ID_REQUIRED');
  ok('stateful_route_unknown_identity_fails_named', (await req('GET', '/api/agent/workspace', SESSION_TOKEN, undefined, { workspaceId: 'ws_ffffffffffffffffffffffff' })).json?.code === 'WORKSPACE_NOT_FOUND');
  ok('legacy_unbound_key_denied_workspace_state', (await req('GET', '/api/agent/workspace', LEGACY_UNBOUND_KEY, undefined, { workspaceId: WORKSPACE_ID })).json?.code === 'WORKSPACE_BINDING_REQUIRED');
  const malformedJsonOpId = `forge_op_${crypto.randomBytes(16).toString('hex')}`;
  const malformedJsonRes = await fetch(BASE + '/api/agent/workspace', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${SESSION_TOKEN}`,
      'Content-Type': 'application/json',
      'x-client-id': CLIENT_ID,
      'x-workspace-id': WORKSPACE_ID,
      'x-forge-operation-id': malformedJsonOpId,
    },
    body: '{invalid-json',
  });
  const malformedJsonRaw = await malformedJsonRes.text();
  let malformedJsonBody = null;
  try { malformedJsonBody = JSON.parse(malformedJsonRaw); } catch { /* checked below */ }
  ok('api_malformed_json_returns_structured_400_without_html',
    malformedJsonRes.status === 400
      && (malformedJsonRes.headers.get('content-type') || '').toLowerCase().includes('application/json')
      && malformedJsonBody?.code === 'INVALID_JSON'
      && malformedJsonBody?.ok === false
      && malformedJsonBody?.success === false
      && !/<!doctype|<html\b/i.test(malformedJsonRaw),
    `status=${malformedJsonRes.status} ct=${malformedJsonRes.headers.get('content-type')} body=${malformedJsonRaw.slice(0, 120)}`);
  const agentSchema = await req('GET', '/api/agent/schema', null);
  const deployStatusEntries = agentSchema.json?.endpoints?.filter(endpoint =>
    endpoint.path === '/api/agent/status' && endpoint.method === 'GET') ?? [];
  const deployStatus = deployStatusEntries[0];
  ok('deploy_status_modes_are_discoverable', agentSchema.status === 200 && deployStatusEntries.length === 1
    && deployStatus.auth === true
    && new RegExp(deployStatus.query?.deployOperationId?.pattern ?? '^$').test('forge_op_0123456789abcdef')
    && JSON.stringify(deployStatus.query?.inspectDeployTarget?.enum) === '["1","managed"]'
    && deployStatus.query.inspectDeployTarget.requires === 'deployOperationId'
    && deployStatus.query.inspectDeployTarget.responseFields?.['1'] === 'targetObservation'
    && deployStatus.query.inspectDeployTarget.responseFields?.managed === 'managedObservation'
    && JSON.stringify(deployStatus.query?.inspectDeployEffect?.enum) === '["1"]'
    && deployStatus.query.inspectDeployEffect.requires === 'deployOperationId'
    && deployStatus.query.inspectDeployEffect.responseField === 'effectReport');
  const parityCensus = agentSchema.json?.ui_action_parity_census;
  ok('ui_action_parity_census_discoverable', agentSchema.status === 200
    && parityCensus?.schemaVersion === 'forge.ui-action-parity.v1'
    && /^[a-f0-9]{64}$/.test(String(parityCensus?.censusHash || ''))
    && Array.isArray(parityCensus?.actions) && parityCensus.actions.length >= 30
    && parityCensus?.summary?.totalActions === parityCensus.actions.length
    && parityCensus?.summary?.available >= 12
    && parityCensus?.summary?.approvalRequired >= 2);
  for (const deployPath of ['/api/agent/deploy', '/api/agent/deploy-verify']) {
    const descriptor = agentSchema.json?.endpoints?.find(endpoint => endpoint.path === deployPath && endpoint.method === 'POST');
    ok(`deploy_identity_contract_discoverable_${deployPath.split('/').pop()}`, descriptor
      && ['expectedModId', 'expectedSourceHash', 'expectedArtifactHash', 'expectedBindingHash', 'acceptances'].every(field => typeof descriptor.body?.[field] === 'string')
      && !JSON.stringify(descriptor).includes('defaults to active workspace'));
  }
  ok('failure_contract_is_discoverable', agentSchema.status === 200 && agentSchema.json?.api_version === '2026-07-30.agent.v4' && Array.isArray(agentSchema.json?.failure_contract?.top_level?.failedStages), JSON.stringify(agentSchema.json?.failure_contract || {}));
  ok('deadline_contract_is_discoverable', agentSchema.json?.request_deadlines?.browser_api_default_ms === 30000 && agentSchema.json?.request_deadlines?.command_job?.maximum_ms === 1800000, JSON.stringify(agentSchema.json?.request_deadlines || {}));
  const capabilityContract = agentSchema.json?.capability_contract;
  const capabilityResponses = new Map([
    ['workspace.read', workspaceSuccess],
    ['workspace.compile', firstCompile],
    ['workspace.compile.result', firstCompileResult],
  ]);
  const assertCapabilityOutput = (id, response, negativeCaseName) => {
    const descriptor = capabilityContract?.capabilities?.find(capability => capability?.id === id);
    const errors = descriptor ? schemaErrors(descriptor.outputSchema, response?.json) : ['descriptor missing'];
    const nativeControlOperation = id === 'performance.native.collect' ? 'start' : id === 'performance.native.stop' ? 'stop' : null;
    // This standalone server has no host IPC. Only these two exact controls have
    // truthful unavailable output witnesses; this never counts as a capture ACK.
    const statusAccepted = nativeControlOperation !== null
      ? response?.status === 503 && response.json?.schemaVersion === 'forge.native-performance.report.v1'
        && response.json?.operation === nativeControlOperation && response.json?.ok === false
        && response.json?.code === 'NATIVE_PERFORMANCE_UNAVAILABLE' && response.json?.availability === 'unavailable'
        && response.json?.unavailableReason === 'transport-absent' && response.json?.ownership === 'none'
        && response.json?.status === null
      : response?.status >= 200 && response.status < 300;
    // Negative probes mutate actual responses but are never canonical samples.
    ok(negativeCaseName || `capability_${id.replaceAll('.', '_')}_output_envelope`,
      negativeCaseName ? statusAccepted === false : statusAccepted && errors.length === 0,
      JSON.stringify({ status: response?.status, statusAccepted, errors }));
    return { id, method: descriptor?.apiBindings?.find(binding => binding?.role === 'primary')?.method,
      path: descriptor?.apiBindings?.find(binding => binding?.role === 'primary')?.path,
      status: response?.status, statusAccepted, required: descriptor?.outputSchema?.required || [], errors };
  };
  const capabilityIds = Array.isArray(capabilityContract?.capabilities)
    ? capabilityContract.capabilities.map(capability => capability?.id)
    : [];
  // Independent semantic inventory: unexpected additions/removals must fail.
  const expectedCapabilityIds = [
    'ai.usage.read',
    'bulk.transform.apply', 'bulk.transform.preview',
    'configuration.access.request', 'configuration.access.status', 'configuration.apply', 'configuration.preview', 'configuration.read', 'configuration.status',
    'contracts.derive', 'contracts.glue.preview', 'contracts.registry.read',
    'deploy.apply', 'deploy.preview', 'deploy.status', 'deploy.undo', 'diagnostics.quick.fixes',
    'expression.check', 'expression.inspect', 'expression.suggest', 'extensions.conflicts.analyze', 'extensions.dependencies.analyze', 'extensions.file.read', 'extensions.overrides.analyze',
    'files.delete', 'files.delete.dir', 'files.inventory.read', 'files.list', 'files.read', 'files.restore', 'files.scaffold', 'files.write',
    'help.bug.report', 'help.knowledge.read', 'history.list', 'history.raw.read', 'history.revert',
    'patch.audit.read', 'patch.base.read', 'patch.diff.simulate', 'patch.readiness.analyze', 'patch.targets.list', 'patch.xpath.complete', 'patch.xpath.synthesize',
    'pattern.library.export', 'pattern.library.receipt', 'pattern.library.record', 'pattern.library.revert', 'pattern.library.search', 'pattern.library.sync',
    'performance.collect', 'performance.native.collect', 'performance.native.read', 'performance.native.stop',
    'performance.profile', 'performance.read', 'project.ai.navigation', 'project.brief.read', 'project.md.navigation', 'project.md.rename', 'project.proof.read', 'project.symbols.search', 'project.validate', 'project.xml.references', 'readiness.read',
    'reference.aiscripts.read', 'reference.coverage.read', 'reference.file.read', 'reference.galaxy.read', 'reference.manifest.list', 'reference.objects.search', 'reference.override.orders.read', 'reference.status.read', 'reference.suggest',
    'release.artifact.verify', 'release.nexus.prepare', 'release.steam.adopt', 'release.steam.prepare', 'release.steam.verify',
    'reviews.warning.revoke', 'rules.suppression.apply', 'rules.suppression.prepare',
    'runtime.bridge.read', 'runtime.control.read', 'runtime.cue.telemetry', 'runtime.debug.read', 'runtime.gamelog.read', 'runtime.health.read', 'runtime.log.diagnose', 'runtime.probe.preview', 'runtime.state.read', 'schema.domain.inspect', 'schema.domains.list', 'schema.element.explain',
    'session.lease.manage', 'session.lease.read',
    'snapshots.create', 'snapshots.delete', 'snapshots.list', 'snapshots.restore', 'studio.preferences.read',
    'text.lookup', 'ui.lua.preview', 'ui.lua.snippets.read', 'ui.vanilla.harvest', 'validation.last.read',
    'workspace.compile', 'workspace.compile.result', 'workspace.domain.read', 'workspace.domain.write', 'workspace.generate.preview', 'workspace.graph.critic', 'workspace.graph.explain', 'workspace.graph.simulate', 'workspace.mod.drift', 'workspace.mod.import', 'workspace.nodes.diagnose', 'workspace.read', 'workspace.roundtrip.check',
  ];
  const sameCapabilityIds = (actual, expected) => Array.isArray(actual)
    && JSON.stringify([...actual].sort()) === JSON.stringify([...expected].sort());
  const expectedCapabilityIdentity = id => `${id}@${['configuration.access.request', 'configuration.preview', 'configuration.read', 'configuration.status', 'files.restore', 'files.write', 'history.list', 'history.revert', 'patch.readiness.analyze', 'workspace.compile', 'workspace.compile.result', 'workspace.domain.read', 'workspace.domain.write', 'workspace.read'].includes(id) ? 2 : 1}`;
  ok('capability_contract_is_versioned_and_hashed',
    capabilityContract?.schemaVersion === 'forge.capability.v1' &&
    /^[a-f0-9]{64}$/.test(String(capabilityContract?.contractHash || '')) &&
    sameCapabilityIds(capabilityContract?.capabilities?.map(capability => `${capability.id}@${capability.version}`),
      expectedCapabilityIds.map(expectedCapabilityIdentity)) &&
    sameCapabilityIds(capabilityIds, expectedCapabilityIds) && new Set(capabilityIds).size === capabilityIds.length,
    JSON.stringify({ schemaVersion: capabilityContract?.schemaVersion, contractHash: capabilityContract?.contractHash, capabilityIds }));
  const validationCapability = capabilityContract?.capabilities?.find(capability => capability?.id === 'project.validate');
  ok('capability_validation_aliases_share_one_id',
    JSON.stringify(validationCapability?.surfaces?.mcp?.map(projection => projection?.id)) === JSON.stringify(['validate_mod', 'author_check', 'stage_and_validate']) &&
    validationCapability?.surfaces?.mcp?.every(projection => projection?.status === 'partial' && typeof projection?.note === 'string') &&
    validationCapability?.apiBindings?.[0]?.path === '/api/agent/project/validate/check' &&
    validationCapability?.apiBindings?.[0]?.fixedBody?.recordBaseline === false &&
    validationCapability?.inputSchema?.properties?.recordBaseline?.enum?.[0] === false &&
    validationCapability?.inputSchema?.anyOf?.some(branch => branch?.required?.[0] === 'project') &&
    validationCapability?.inputSchema?.anyOf?.some(branch => branch?.required?.[0] === 'fromPath'),
    JSON.stringify(validationCapability || {}));
  const expressionInspectRoute = '/api/agent/expressions/inspect';
  const expressionInspectCapability = capabilityContract?.capabilities?.find(capability => capability?.id === 'expression.inspect');
  ok('expression_inspect_capability_is_a_distinct_optional_workspace_read',
    expressionInspectCapability?.version === 1 && expressionInspectCapability?.context?.workspace === 'optional'
      && expressionInspectCapability?.access?.public === false && expressionInspectCapability?.access?.studioSession === true
      && sameCapabilityIds(expressionInspectCapability.access.agentScopes, ['read', 'write', 'deploy'])
      && expressionInspectCapability.apiBindings?.length === 1
      && expressionInspectCapability.apiBindings[0]?.path === expressionInspectRoute
      && expressionInspectCapability.apiBindings[0]?.method === 'POST'
      && expressionInspectCapability.apiBindings[0]?.role === 'primary'
      && sameCapabilityIds(expressionInspectCapability.effects, ['read', 'analyze'])
      && expressionInspectCapability.surfaces?.mcp?.length === 1
      && expressionInspectCapability.surfaces.mcp[0]?.id === 'inspect_expression'
      && expressionInspectCapability.surfaces.mcp[0]?.status === 'connected');
  const textLookupRoute = '/api/agent/text/lookup';
  const textCapability = capabilityContract?.capabilities?.find(capability => capability?.id === 'text.lookup');
  ok('text_lookup_capability_exposes_one_read_only_binding_and_mcp_tool',
    textCapability?.version === 1 && textCapability?.context?.workspace === 'required'
      && textCapability?.access?.public === false && textCapability?.access?.studioSession === true
      && sameCapabilityIds(textCapability.access.agentScopes, ['read', 'write', 'deploy'])
      && textCapability.apiBindings?.length === 1 && textCapability.apiBindings[0]?.path === textLookupRoute
      && textCapability.apiBindings[0]?.method === 'POST' && textCapability.apiBindings[0]?.role === 'primary'
      && sameCapabilityIds(textCapability.effects, ['read', 'analyze'])
      && textCapability.surfaces?.mcp?.length === 1 && textCapability.surfaces.mcp[0]?.id === 'lookup_text'
      && textCapability.surfaces.mcp[0]?.status === 'connected');
  const previewCapability = capabilityContract?.capabilities?.find(capability => capability?.id === 'workspace.generate.preview');
  ok('capability_generation_is_discovery_only_preview',
    previewCapability?.apiBindings?.[0]?.path === '/api/agent/generate/preview' &&
    previewCapability?.apiBindings?.[0]?.fixedBody?.apply === false &&
    previewCapability?.inputSchema?.properties?.diagnostics === undefined &&
    previewCapability?.effects?.includes('spend') &&
    previewCapability?.surfaces?.mcp?.length === 0,
    JSON.stringify(previewCapability || {}));
  ok('capability_contract_has_no_volatile_timestamp',
    capabilityContract && !Object.hasOwn(capabilityContract, 'generatedAt') && !Object.hasOwn(capabilityContract, 'timestamp'));
  ok('capability_outputs_have_versioned_minimum_envelopes',
    capabilityContract?.capabilities?.every(capability =>
      capability?.outputSchema?.type === 'object' &&
      Array.isArray(capability?.outputSchema?.required) &&
      capability.outputSchema.required.length > 0 &&
      capability.outputSchema.required.every(key => Object.hasOwn(capability.outputSchema.properties || {}, key))));
  const missingFieldErrors = schemaErrors({ type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false }, {});
  const wrongTypeErrors = schemaErrors({ type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false }, { value: 1 });
  ok('capability_output_schema_oracle_rejects_missing_and_wrong_type',
    missingFieldErrors.some(error => error.includes('required')) && wrongTypeErrors.some(error => error.includes('expected string')),
    JSON.stringify({ missingFieldErrors, wrongTypeErrors }));
  const patchCapability = capabilityContract?.capabilities?.find(capability => capability?.id === 'patch.readiness.analyze');
  ok('capability_surface_gaps_are_explicit',
    validationCapability?.surfaces?.cli?.some(projection => projection?.id === 'validate:mod' && projection?.status === 'partial') &&
    validationCapability?.surfaces?.builtInHarness?.every(projection => projection?.status === 'disconnected') &&
    patchCapability?.surfaces?.ui?.some(projection => projection?.status === 'disconnected') &&
    previewCapability?.surfaces?.builtInHarness?.some(projection => projection?.status === 'connected'));
  const invalidCapabilityValidation = await req('POST', '/api/agent/project/validate/check', SESSION_TOKEN, { project: { files: [] }, unexpected: true });
  ok('capability_validation_rejects_undeclared_input',
    isProjectInputRefusal(invalidCapabilityValidation)
      && invalidCapabilityValidation.json.error === 'Body has unknown fields: unexpected.',
    JSON.stringify(invalidCapabilityValidation.json));
  const previewBefore = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const hostilePreview = await req('POST', '/api/agent/generate/preview', SESSION_TOKEN, {
    prompt: '__FORGE_ROUTE_TEST_PREVIEW__',
    currentWorkspace: previewBefore.json?.workspace,
    apply: true,
  });
  capabilityResponses.set('workspace.generate.preview', hostilePreview);
  const previewAfter = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  ok('capability_preview_route_forces_hostile_apply_false',
    hostilePreview.status === 200 && hostilePreview.json?.success === true && hostilePreview.json?.applied === false,
    JSON.stringify({ status: hostilePreview.status, applied: hostilePreview.json?.applied, error: hostilePreview.json?.error }));
  ok('capability_preview_route_leaves_workspace_head_unchanged',
    previewBefore.status === 200 && previewAfter.status === 200 &&
    previewBefore.json?.workspaceHash === previewAfter.json?.workspaceHash &&
    previewBefore.json?.snapshotHash === previewAfter.json?.snapshotHash &&
    previewBefore.json?.version === previewAfter.json?.version,
    JSON.stringify({ before: previewBefore.json?.snapshotHash, after: previewAfter.json?.snapshotHash }));
  const blindGeneratedApply = await req('POST', '/api/agent/generate', SESSION_TOKEN, {
    prompt: '__FORGE_ROUTE_TEST_PREVIEW__', currentWorkspace: previewAfter.json?.workspace, apply: true,
  });
  ok('legacy_generation_rejects_blind_apply_before_provider_work',
    blindGeneratedApply.status === 409 && blindGeneratedApply.json?.error === 'generation_precondition_required' &&
    blindGeneratedApply.json?.generatedWorkspace === undefined,
    JSON.stringify(blindGeneratedApply.json || {}));
  const headOnlyGeneratedApply = await req('POST', '/api/agent/generate', SESSION_TOKEN, {
    prompt: '__FORGE_ROUTE_TEST_PREVIEW__', currentWorkspace: previewAfter.json?.workspace, apply: true,
    expectedHead: previewAfter.json?.workspaceHash,
  });
  ok('legacy_generation_rejects_head_only_apply_before_provider_work',
    headOnlyGeneratedApply.status === 409 && headOnlyGeneratedApply.json?.error === 'generation_precondition_required' &&
    headOnlyGeneratedApply.json?.generatedWorkspace === undefined,
    JSON.stringify(headOnlyGeneratedApply.json || {}));
  const generatedApply = await req('POST', '/api/agent/generate', SESSION_TOKEN, {
    prompt: '__FORGE_ROUTE_TEST_PREVIEW__',
    currentWorkspace: previewAfter.json?.workspace,
    apply: true,
    expectedHead: previewAfter.json?.workspaceHash,
    expectedSnapshotHash: previewAfter.json?.snapshotHash,
  });
  const afterGeneratedApply = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  ok('legacy_generation_returns_authoritative_paired_post_write_identities',
    generatedApply.status === 200 && generatedApply.json?.applied === true &&
    typeof generatedApply.json?.workspaceHash === 'string' &&
    typeof generatedApply.json?.snapshotHash === 'string' &&
    generatedApply.json.workspaceHash === afterGeneratedApply.json?.workspaceHash &&
    generatedApply.json.snapshotHash === afterGeneratedApply.json?.snapshotHash &&
    JSON.stringify(generatedApply.json?.workspace) === JSON.stringify(afterGeneratedApply.json?.workspace),
    JSON.stringify({ status: generatedApply.status, workspaceHash: generatedApply.json?.workspaceHash, snapshotHash: generatedApply.json?.snapshotHash }));
  const generationThemeWrite = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
    workspace: {
      ...afterGeneratedApply.json?.workspace,
      uiTheme: { ...afterGeneratedApply.json?.workspace?.uiTheme, accentColor: '#123abc' },
    },
    expectedHead: afterGeneratedApply.json?.workspaceHash,
    expectedSnapshotHash: afterGeneratedApply.json?.snapshotHash,
  });
  const staleGeneration = await req('POST', '/api/agent/generate', SESSION_TOKEN, {
    prompt: '__FORGE_ROUTE_TEST_PREVIEW__',
    currentWorkspace: afterGeneratedApply.json?.workspace,
    apply: true,
    expectedHead: afterGeneratedApply.json?.workspaceHash,
    expectedSnapshotHash: afterGeneratedApply.json?.snapshotHash,
  });
  const afterStaleGeneration = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  ok('legacy_generation_rejects_snapshot_only_staleness_before_provider_work',
    generationThemeWrite.status === 200 &&
    generationThemeWrite.json?.workspaceHash === afterGeneratedApply.json?.workspaceHash &&
    generationThemeWrite.json?.snapshotHash !== afterGeneratedApply.json?.snapshotHash &&
    staleGeneration.status === 409 && staleGeneration.json?.error === 'snapshot_conflict' &&
    staleGeneration.json?.generatedWorkspace === undefined &&
    staleGeneration.json?.currentSnapshotHash === generationThemeWrite.json?.snapshotHash &&
    afterStaleGeneration.json?.snapshotHash === generationThemeWrite.json?.snapshotHash,
    JSON.stringify({ write: generationThemeWrite.status, stale: staleGeneration.json, after: afterStaleGeneration.json?.snapshotHash }));
  const heldBefore = afterStaleGeneration;
  const heldMarker = path.join(aiMarkerDir, '__FORGE_ROUTE_TEST_HELD__.held');
  const heldGenerationPromise = req('POST', '/api/agent/generate', SESSION_TOKEN, {
    prompt: '__FORGE_ROUTE_TEST_HELD__',
    currentWorkspace: heldBefore.json?.workspace,
    apply: true,
    expectedHead: heldBefore.json?.workspaceHash,
    expectedSnapshotHash: heldBefore.json?.snapshotHash,
  });
  for (let attempt = 0; attempt < 80 && !fs.existsSync(heldMarker); attempt++) await sleep(25);
  const heldConcurrentWrite = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
    workspace: {
      ...heldBefore.json?.workspace,
      uiTheme: { ...heldBefore.json?.workspace?.uiTheme, accentColor: '#456def' },
    },
    expectedHead: heldBefore.json?.workspaceHash,
    expectedSnapshotHash: heldBefore.json?.snapshotHash,
  });
  const heldGeneration = await heldGenerationPromise;
  const afterHeldGeneration = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  ok('legacy_generation_rechecks_snapshot_after_held_provider_before_single_commit',
    fs.existsSync(heldMarker) && heldConcurrentWrite.status === 200 &&
    heldGeneration.status === 409 && heldGeneration.json?.error === 'snapshot_conflict' &&
    heldGeneration.json?.generatedWorkspace &&
    afterHeldGeneration.json?.snapshotHash === heldConcurrentWrite.json?.snapshotHash &&
    afterHeldGeneration.json?.workspace?.uiTheme?.accentColor === '#456def',
    JSON.stringify({ marker: fs.existsSync(heldMarker), concurrent: heldConcurrentWrite.status, generation: heldGeneration.status, after: afterHeldGeneration.json?.snapshotHash }));
  const deadlineBefore = afterHeldGeneration;
  const deadlineMarker = path.join(aiMarkerDir, '__FORGE_ROUTE_TEST_DEADLINE__.held');
  const deadlineGeneration = await req('POST', '/api/agent/generate', SESSION_TOKEN, {
    prompt: '__FORGE_ROUTE_TEST_DEADLINE__',
    currentWorkspace: deadlineBefore.json?.workspace,
    apply: true,
    expectedHead: deadlineBefore.json?.workspaceHash,
    expectedSnapshotHash: deadlineBefore.json?.snapshotHash,
  }, { headers: { 'x-forge-route-test-deadline': '1' } });
  await sleep(500);
  const afterDeadlineGeneration = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  ok('legacy_generation_deadline_cannot_mutate_after_client_failure',
    fs.existsSync(deadlineMarker) && deadlineGeneration.status === 504 &&
    deadlineGeneration.json?.code === 'REQUEST_DEADLINE_EXCEEDED' &&
    afterDeadlineGeneration.json?.workspaceHash === deadlineBefore.json?.workspaceHash &&
    afterDeadlineGeneration.json?.snapshotHash === deadlineBefore.json?.snapshotHash,
    JSON.stringify({ marker: fs.existsSync(deadlineMarker), status: deadlineGeneration.status, before: deadlineBefore.json?.snapshotHash, after: afterDeadlineGeneration.json?.snapshotHash }));
  const elementExplain = await req('GET', '/api/agent/lang/element-explain?file=md%2Fx.xml&tag=set_value', null);
  capabilityResponses.set('schema.element.explain', elementExplain);
  ok('capability_element_explain_primary_returns_declared_envelope',
    elementExplain.status === 200 && elementExplain.json?.tag === 'set_value' &&
    typeof elementExplain.json?.known === 'boolean' && Array.isArray(elementExplain.json?.requiredAttrs) &&
    typeof elementExplain.json?.attrCount === 'number' && Array.isArray(elementExplain.json?.attrs),
    JSON.stringify(elementExplain.json || {}));
  const invalidElementExplain = await req('GET', '/api/agent/lang/element-explain?tag=set_value&root=undeclared', null);
  ok('capability_element_explain_rejects_undeclared_query',
    invalidElementExplain.status === 400 && invalidElementExplain.json?.code === 'CAPABILITY_INPUT_INVALID');
  const readinessCapabilityResponse = await req('GET', '/api/agent/readiness', SESSION_TOKEN);
  capabilityResponses.set('readiness.read', readinessCapabilityResponse);
  const schemaDomainsCapabilityResponse = await req('GET', '/api/agent/schema-registry', null);
  capabilityResponses.set('schema.domains.list', schemaDomainsCapabilityResponse);

  // R7: a corrupt persistent spend ledger must be explicit in the readout and must stop
  // the paid-call chokepoint before provider selection/key lookup/network dispatch.
  const aiUsageFile = path.join(dataDir, 'ai-usage.json');
  fs.writeFileSync(aiUsageFile, '{corrupt');
  const corruptUsage = await req('GET', '/api/ai/usage', SESSION_TOKEN);
  ok('corrupt_spend_meter_is_explicit_in_readout', corruptUsage.status === 200 && corruptUsage.json?.meterAvailable === false && typeof corruptUsage.json?.meterError === 'string', JSON.stringify(corruptUsage.json || {}));
  const unknownInputWorkspaceId = 'ws_missing_input_precedence';
  const invalidCapabilityPreview = await req('POST', '/api/agent/generate/preview', SESSION_TOKEN,
    { prompt: 'must not dispatch', diagnostics: [] }, { workspaceId: unknownInputWorkspaceId });
  ok('capability_preview_rejects_ignored_diagnostics_before_authority_or_provider',
    invalidCapabilityPreview.status === 400 && invalidCapabilityPreview.json?.code === 'CAPABILITY_INPUT_INVALID',
    JSON.stringify(invalidCapabilityPreview.json || {}));
  const invalidPromptPreview = await req('POST', '/api/agent/generate/preview', SESSION_TOKEN, { prompt: { disguised: 'provider work' }, apply: false });
  ok('capability_preview_rejects_non_string_prompt_before_spend_boundary',
    invalidPromptPreview.status === 400 && invalidPromptPreview.json?.code === 'CAPABILITY_INPUT_INVALID' &&
    /string prompt/i.test(invalidPromptPreview.json?.error || ''),
    JSON.stringify(invalidPromptPreview.json || {}));
  const invalidLegacyBody = await req('POST', '/api/agent/generate', SESSION_TOKEN, [], { workspaceId: unknownInputWorkspaceId });
  ok('legacy_generation_rejects_non_object_body_before_authority_or_spend',
    invalidLegacyBody.status === 400 && invalidLegacyBody.json?.code === 'CAPABILITY_INPUT_INVALID' &&
    /JSON object body/i.test(invalidLegacyBody.json?.error || ''),
    JSON.stringify(invalidLegacyBody.json || {}));
  const invalidLegacyPrompt = await req('POST', '/api/agent/generate', SESSION_TOKEN,
    { prompt: { disguised: 'provider work' }, apply: false }, { workspaceId: unknownInputWorkspaceId });
  ok('legacy_generation_rejects_non_string_prompt_before_authority_or_spend',
    invalidLegacyPrompt.status === 400 && invalidLegacyPrompt.json?.code === 'CAPABILITY_INPUT_INVALID' &&
    /string prompt/i.test(invalidLegacyPrompt.json?.error || ''),
    JSON.stringify(invalidLegacyPrompt.json || {}));
  const invalidLegacyWorkspace = await req('POST', '/api/agent/generate', SESSION_TOKEN,
    { prompt: 'must not dispatch', currentWorkspace: [], apply: false }, { workspaceId: unknownInputWorkspaceId });
  ok('legacy_generation_rejects_non_object_workspace_before_authority_or_spend',
    invalidLegacyWorkspace.status === 400 && invalidLegacyWorkspace.json?.code === 'CAPABILITY_INPUT_INVALID' &&
    /currentWorkspace must be a JSON object/i.test(invalidLegacyWorkspace.json?.error || ''),
    JSON.stringify(invalidLegacyWorkspace.json || {}));
  const invalidLegacyApply = await req('POST', '/api/agent/generate', SESSION_TOKEN,
    { prompt: 'must not dispatch', apply: 'false' }, { workspaceId: unknownInputWorkspaceId });
  ok('legacy_generation_rejects_non_boolean_apply_before_authority_or_spend',
    invalidLegacyApply.status === 400 && invalidLegacyApply.json?.code === 'CAPABILITY_INPUT_INVALID' &&
    /apply must be boolean/i.test(invalidLegacyApply.json?.error || ''),
    JSON.stringify(invalidLegacyApply.json || {}));
  const invalidLegacySnapshotHash = await req('POST', '/api/agent/generate', SESSION_TOKEN,
    { prompt: 'must not dispatch', apply: true, expectedSnapshotHash: 42 }, { workspaceId: unknownInputWorkspaceId });
  ok('legacy_generation_rejects_non_string_snapshot_hash_before_authority_or_spend',
    invalidLegacySnapshotHash.status === 400 && invalidLegacySnapshotHash.json?.code === 'CAPABILITY_INPUT_INVALID' &&
    /expectedSnapshotHash must be a string/i.test(invalidLegacySnapshotHash.json?.error || ''),
    JSON.stringify(invalidLegacySnapshotHash.json || {}));
  const refusedPaidCall = await req('POST', '/api/gemini', SESSION_TOKEN, { prompt: 'R7 meter failure fixture' }, {
    headers: { 'x-custom-api-key': 'route-test-key-never-dispatched' },
  });
  ok('corrupt_spend_meter_refuses_before_provider_dispatch', refusedPaidCall.status === 500 && /spend meter unavailable.*refused before network dispatch/i.test(refusedPaidCall.json?.error || ''), JSON.stringify(refusedPaidCall.json || {}));
  fs.unlinkSync(aiUsageFile);
  const firstRunUsage = await req('GET', '/api/ai/usage', SESSION_TOKEN);
  ok('missing_spend_meter_is_valid_first_run', firstRunUsage.status === 200 && firstRunUsage.json?.meterAvailable === true && firstRunUsage.json?.totalToday === 0, JSON.stringify(firstRunUsage.json || {}));

  const responseTimeoutStarted = Date.now();
  const responseTimeout = await req('GET', '/api/agent/timeout-drill', null);
  const responseTimeoutElapsed = Date.now() - responseTimeoutStarted;
  ok('server_response_deadline_returns_504', responseTimeout.status === 504 && responseTimeout.json?.code === 'REQUEST_DEADLINE_EXCEEDED' && responseTimeout.json?.success === false && responseTimeout.json?.failedStages?.includes('request_deadline'), `status=${responseTimeout.status} elapsed=${responseTimeoutElapsed}ms`);
  ok('server_response_deadline_preempts_handler', responseTimeoutElapsed < 300, `elapsed=${responseTimeoutElapsed}ms`);

  const invalidJobTimeout = await req('POST', '/api/run_command/job', SESSION_TOKEN, { cmd: 'echo should-not-run', timeoutMs: 99 });
  ok('invalid_job_timeout_rejected_before_spawn', invalidJobTimeout.status === 400 && invalidJobTimeout.json?.code === 'INVALID_JOB_TIMEOUT');
  const sleepCommand = process.platform === 'win32'
    ? 'powershell -NoProfile -NonInteractive -Command "Start-Sleep -Seconds 5"'
    : 'sleep 5';
  const timedJobStart = await req('POST', '/api/run_command/job', SESSION_TOKEN, { cmd: sleepCommand, timeoutMs: 200 });
  let timedJob = null;
  const timedJobDeadline = Date.now() + 3000;
  while (timedJobStart.json?.jobId && Date.now() < timedJobDeadline) {
    await sleep(50);
    timedJob = await req('GET', `/api/run_command/job/${timedJobStart.json.jobId}`, SESSION_TOKEN);
    if (timedJob.json?.status === 'timed_out' && timedJob.json?.processExited === true) break;
  }
  ok('async_job_deadline_is_reported', timedJobStart.status === 200 && timedJobStart.json?.timeoutMs === 200 && timedJob?.json?.status === 'timed_out' && timedJob?.json?.success === false && timedJob?.json?.code === 'COMMAND_DEADLINE_EXCEEDED' && timedJob?.json?.failedStages?.includes('command') && typeof timedJob?.json?.error === 'string', JSON.stringify(timedJob?.json || {}));
  ok('async_job_process_exits_after_tree_kill', timedJob?.json?.processExited === true, JSON.stringify(timedJob?.json || {}));

  // --- public canonical reference API + raw-file containment ---
  const factions = await req('GET', '/api/reference/factions', null);
  ok('reference_factions_public_and_canonical', factions.status === 200 && factions.json?.[0]?.id === 'routefixture');
  ok('success_array_shape_is_not_enveloped', Array.isArray(factions.json) && !Object.prototype.hasOwnProperty.call(factions.json, 'failedStages'));
  const rawFaction = await req('GET', '/api/reference/file?path=libraries/factions.xml', null);
  ok('reference_file_returns_real_raw_file', rawFaction.status === 200 && rawFaction.raw.includes('routefixture'));
  const referenceTraversal = await req('GET', '/api/reference/file?path=../outside.xml', null);
  ok('reference_file_traversal_rejected', referenceTraversal.status === 403, `status=${referenceTraversal.status}`);

  // B83: the externally visible artifact oracle must prove locked-root fallback,
  // rollback, lock-code scoping, and transaction-sibling cleanup—not merely return pass:true.
  // #97: the extension doctor's Lua cache serves identical findings and misses on a changed Lua byte.
  const doctorSelftest = await req('GET', '/api/agent/extension-doctor-selftest', SESSION_TOKEN);
  ok('extension_doctor_selftest_passes_with_lua_cache', doctorSelftest.status === 200 && doctorSelftest.json?.pass === true
    && doctorSelftest.json?.checks?.luaCacheStable === true && doctorSelftest.json?.checks?.luaCacheMissesOnChange === true,
    JSON.stringify(doctorSelftest.json?.checks || doctorSelftest.json));
  const artifactSelftest = await req('GET', '/api/agent/artifact-pipeline-selftest', null);
  const artifactChecks = new Map((artifactSelftest.json?.checks || []).map(check => [check.name, check.pass]));
  const requiredArtifactChecks = [
    'locked-root EBUSY fallback deploys without moving target root',
    'locked-root EPERM fallback deploys without moving target root',
    'locked-root fallback restores exact original tree',
    'locked-root rollback leaves no transaction siblings',
    'incomplete locked-root backup fails closed',
    'incomplete backup never mutates target',
    'non-lock rename error fails without fallback',
    'non-lock rename error leaves target unchanged',
    'artifact promotion transient EPERM retries once and publishes exact bytes',
    'artifact promotion transient EBUSY retries once and publishes exact bytes',
    'artifact promotion persistent lock exhausts four attempts without success',
    'artifact promotion real waits retain the finite retry budget',
    'artifact promotion persistent lock restores exact previous-good bytes',
    'artifact promotion non-lock refusal is immediate and preserves the incumbent',
    'artifact promotion occupied destination preserves foreign bytes and backup',
    'artifact promotion identical-occupied destination preserves foreign bytes and backup',
    'artifact promotion changed stage bytes are retained on refusal',
    'artifact promotion stage-identity substitution preserves both physical trees',
    'artifact promotion container-identity substitution preserves both physical trees',
    'artifact promotion parent-identity substitution preserves both physical trees',
    'artifact promotion incumbent drift refuses before backup',
    'artifact promotion rollback failure retains exact previous-good backup',
    'artifact promotion partial cleanup remains an error and retains owned evidence',
    'artifact promotion changed output never reports success or erases foreign bytes',
    'artifact promotion retry stays disabled without private artifact opt-in',
    'verified deploy recovery restores exact prior tree',
    'deploy recovery rejects a stale post-state',
    'deploy recovery rejects a corrupt pre-state payload',
    'first-deploy recovery removes the new target atomically',
    'first-deploy EXDEV fallback removes target after verified quarantine copy',
    'first-deploy EXDEV fallback leaves an exact quarantine tree',
    'first-deploy EXDEV fallback consumes the receipt exactly once',
    'first-deploy EXDEV recovery refuses replay consumption',
    'first-deploy non-EXDEV rename error fails closed without fallback',
    'first-deploy non-EXDEV rename error leaves target and receipt unchanged',
    'first-deploy EXDEV corrupt quarantine fails closed',
    'first-deploy EXDEV corrupt quarantine leaves target exact and receipt ready',
    'first-deploy EXDEV target-removal failure restores exact target',
    'first-deploy EXDEV target-removal failure leaves receipt ready',
    'first-deploy EXDEV consume failure restores exact post-deploy target',
    'first-deploy EXDEV consume failure leaves receipt ready and quarantine reusable',
    'first-deploy EXDEV failed consume can be retried safely',
  ];
  ok('artifact_selftest_public_and_green', artifactSelftest.status === 200 && artifactSelftest.json?.pass === true, `status=${artifactSelftest.status} summary=${artifactSelftest.json?.summary} failures=${JSON.stringify(artifactSelftest.json?.checks?.filter(c => !c.pass) || [])}`);
  ok('artifact_selftest_proves_locked_root_transaction', requiredArtifactChecks.every(name => artifactChecks.get(name) === true), JSON.stringify(Object.fromEntries(requiredArtifactChecks.map(name => [name, artifactChecks.get(name)]))));

  // --- mint a read + a write agent key with the session token ---
  const mkKey = async (scope, extra = {}) => {
    const response = await req('POST', '/api/agent/keys', SESSION_TOKEN, {
      label: `route-int-${scope}`, scope, ttl: '1h', ...extra,
    });
    return { response, token: response.json && (response.json.token || response.json.key) };
  };
  const readMint = await mkKey('read');
  const writeMint = await mkKey('write');
  const deployMint = await mkKey('deploy');
  const readKey = readMint.token;
  const writeKey = writeMint.token;
  const deployKey = deployMint.token;
  ok('minted_read_write_and_deploy_keys', !!readKey && !!writeKey && !!deployKey &&
    [readMint, writeMint, deployMint].every(result => result.response.json?.record?.authorityMode === 'preset'),
  `read=${!!readKey} write=${!!writeKey} deploy=${!!deployKey}`);

  // --- mod-aware runtime debugger route: immutable authority, compatibility shape, and oracle ---
  const hostileRuntimeAlias = 'x4_ailive';
  const runtimeBriefPath = `/api/agent/debug-watcher/brief?${new URLSearchParams({
    modId: hostileRuntimeAlias,
    expect: 'marker:never-seen',
  })}`;
  const runtimeBrief = await req('GET', runtimeBriefPath, SESSION_TOKEN, undefined, {
    workspaceId: SECOND_WORKSPACE_ID,
    clientId: SECOND_CLIENT_ID,
  });
  const runtimeJson = runtimeBrief.json || {};
  const runtimePayload = runtimeJson.runtimeDebugger;
  const runtimeAuthority = runtimePayload?.authority;
  const runtimeIdentity = runtimePayload?.identity;
  const runtimeVerdict = runtimePayload?.verdict;
  const runtimeLogPath = path.resolve(path.join(gameRoot, 'debuglog.txt'));
  const redactedRuntimeLogPath = process.env.USERPROFILE && runtimeLogPath.toLowerCase().startsWith(process.env.USERPROFILE.toLowerCase())
    ? `%USERPROFILE%${runtimeLogPath.slice(process.env.USERPROFILE.length)}`
    : runtimeLogPath;
  ok('runtime_debugger_brief_preserves_legacy_shape_and_adds_payload',
    runtimeBrief.status === 200
      && typeof runtimeJson.status?.status === 'string'
      && typeof runtimeJson.status?.summary === 'string'
      && Array.isArray(runtimeJson.timeline)
      && typeof runtimeJson.brief === 'string'
      && Object.prototype.hasOwnProperty.call(runtimeJson.sinceDeploy || {}, 'changedSinceDeploy')
      && typeof runtimeJson.sinceDeploy?.changedSinceDeploy === 'boolean'
      && runtimePayload?.schemaVersion === 1
      && runtimeAuthority && runtimeIdentity && runtimePayload?.session
      && typeof runtimePayload.coverage?.target === 'number'
      && runtimePayload.coverage.target === 0.99
      && Array.isArray(runtimePayload.incidents) && runtimePayload.incidents.length <= 64
      && Array.isArray(runtimePayload.expectedSteps) && runtimePayload.expectedSteps.length <= 32
      && Number.isFinite(runtimePayload.hiddenOtherModCount)
      && Number.isFinite(runtimePayload.ambiguousCount)
      && typeof runtimeVerdict?.state === 'string',
    JSON.stringify({ status: runtimeBrief.status, legacy: Object.keys(runtimeJson), runtime: runtimePayload }));
  ok('runtime_debugger_brief_uses_addressed_workspace_not_hostile_alias',
    runtimeBrief.status === 200
      && runtimeAuthority?.workspaceId === SECOND_WORKSPACE_ID
      && runtimeAuthority?.contentId === 'x4_ai_influence'
      && runtimeAuthority?.deployedFolder === 'x4_ai_influence'
      && runtimeIdentity?.workspaceId === SECOND_WORKSPACE_ID
      && runtimeIdentity?.contentIds?.includes('x4_ai_influence')
      && runtimeIdentity?.deployedFolders?.includes('x4_ai_influence')
      && runtimeIdentity?.inventoryComplete === true
      && runtimeIdentity?.inventoryOtherExtensionCount === 0
      && !runtimeIdentity?.contentIds?.includes(hostileRuntimeAlias)
      && !runtimeIdentity?.deployedFolders?.includes(hostileRuntimeAlias)
      && String(runtimePayload?.session?.logPath || '').toLowerCase() === redactedRuntimeLogPath.toLowerCase(),
    JSON.stringify({ authority: runtimeAuthority, identity: runtimeIdentity, logPath: runtimePayload?.session?.logPath }));
  ok('runtime_debugger_brief_rejects_false_clean_without_current_execution_evidence',
    runtimeBrief.status === 200
      && runtimeJson.status?.status !== 'clean'
      && runtimeVerdict?.state !== 'loaded_clean'
      && runtimePayload?.session?.state !== 'current'
      && runtimeVerdict?.currentSession !== true,
    JSON.stringify({ legacyStatus: runtimeJson.status?.status, session: runtimePayload?.session, verdict: runtimeVerdict }));

  const canonicalRuntimePath = `/api/agent/runtime-debugger?${new URLSearchParams({ expect: 'marker:never-seen' })}`;
  const runtimeLogBeforeCanonical = fs.readFileSync(runtimeLogPath);
  const addressedWorkspaceBeforeCanonical = await req('GET', '/api/agent/workspace', SESSION_TOKEN, undefined, {
    workspaceId: SECOND_WORKSPACE_ID,
    clientId: SECOND_CLIENT_ID,
  });
  const canonicalRuntime = await req('GET', canonicalRuntimePath, SESSION_TOKEN, undefined, {
    workspaceId: SECOND_WORKSPACE_ID,
    clientId: SECOND_CLIENT_ID,
  });
  const canonicalRuntimeJson = canonicalRuntime.json || {};
  const runtimeLogAfterCanonical = fs.readFileSync(runtimeLogPath);
  const addressedWorkspaceAfterCanonical = await req('GET', '/api/agent/workspace', SESSION_TOKEN, undefined, {
    workspaceId: SECOND_WORKSPACE_ID,
    clientId: SECOND_CLIENT_ID,
  });
  const comparableRuntimePayload = payload => {
    const copy = JSON.parse(JSON.stringify(payload || null));
    if (copy?.session) delete copy.session.observedAt;
    // C06 adds the addressed subject to each response's top level. The legacy
    // runtimeDebugger field remains the adapter payload, without that envelope.
    if (copy) for (const field of ['modId', 'modVersion', 'sourceHash', 'sourceHashScope']) delete copy[field];
    return copy;
  };
  const noLeak = response => !String(response.raw || '').includes(SESSION_TOKEN) && !String(response.raw || '').includes(runtimeLogPath);
  capabilityResponses.set('runtime.debug.read', canonicalRuntime);
  ok('canonical_runtime_debugger_returns_addressed_payload',
    canonicalRuntime.status === 200
      && canonicalRuntimeJson?.schemaVersion === 1
      && canonicalRuntimeJson?.authority?.workspaceId === SECOND_WORKSPACE_ID
      && canonicalRuntimeJson?.identity?.workspaceId === SECOND_WORKSPACE_ID
      && canonicalRuntimeJson?.session
      && canonicalRuntimeJson?.coverage
      && Array.isArray(canonicalRuntimeJson?.expectedSteps)
      && Array.isArray(canonicalRuntimeJson?.incidents)
      && canonicalRuntimeJson?.verdict
      && !Object.prototype.hasOwnProperty.call(canonicalRuntimeJson, 'runtimeDebugger')
      && !Object.prototype.hasOwnProperty.call(canonicalRuntimeJson, 'brief')
      && !Object.prototype.hasOwnProperty.call(canonicalRuntimeJson, 'status'),
    JSON.stringify({ status: canonicalRuntime.status, keys: Object.keys(canonicalRuntimeJson), authority: canonicalRuntimeJson.authority }));
  ok('canonical_runtime_debugger_matches_legacy_payload',
    canonicalRuntime.status === 200
      && canonicalRuntimeJson.modId === 'x4_ai_influence'
      && canonicalRuntimeJson.modId === addressedWorkspaceBeforeCanonical.json?.modId
      && canonicalRuntimeJson.modVersion === addressedWorkspaceBeforeCanonical.json?.modVersion
      && canonicalRuntimeJson.sourceHash === addressedWorkspaceBeforeCanonical.json?.workspaceHash
      && canonicalRuntimeJson.sourceHashScope === 'workspace-head'
      && runtimeJson.modId === canonicalRuntimeJson.modId
      && runtimeJson.modVersion === canonicalRuntimeJson.modVersion
      && runtimeJson.sourceHash === canonicalRuntimeJson.sourceHash
      && runtimeJson.sourceHashScope === canonicalRuntimeJson.sourceHashScope
      && JSON.stringify(comparableRuntimePayload(canonicalRuntimeJson)) === JSON.stringify(comparableRuntimePayload(runtimePayload)),
    JSON.stringify({ canonical: canonicalRuntimeJson, legacy: runtimePayload }));
  ok('canonical_runtime_debugger_does_not_write_workspace_or_game_log',
    Buffer.compare(runtimeLogBeforeCanonical, runtimeLogAfterCanonical) === 0
      && addressedWorkspaceBeforeCanonical.status === 200
      && addressedWorkspaceAfterCanonical.status === 200
      && addressedWorkspaceBeforeCanonical.json?.workspaceHash === addressedWorkspaceAfterCanonical.json?.workspaceHash
      && addressedWorkspaceBeforeCanonical.json?.snapshotHash === addressedWorkspaceAfterCanonical.json?.snapshotHash,
    JSON.stringify({
      logBytesBefore: runtimeLogBeforeCanonical.length,
      logBytesAfter: runtimeLogAfterCanonical.length,
      workspaceBefore: addressedWorkspaceBeforeCanonical.json?.workspaceHash,
      workspaceAfter: addressedWorkspaceAfterCanonical.json?.workspaceHash,
      snapshotBefore: addressedWorkspaceBeforeCanonical.json?.snapshotHash,
      snapshotAfter: addressedWorkspaceAfterCanonical.json?.snapshotHash,
    }));
  const canonicalExpectTooLongPath = `/api/agent/runtime-debugger?${new URLSearchParams({ expect: 'x'.repeat(257) })}`;
  const canonicalExpectTooLong = await req('GET', canonicalExpectTooLongPath, SESSION_TOKEN, undefined, {
    workspaceId: SECOND_WORKSPACE_ID,
    clientId: SECOND_CLIENT_ID,
  });
  ok('canonical_runtime_debugger_rejects_expect_over_256_characters',
    canonicalExpectTooLong.status === 400
      && canonicalExpectTooLong.json?.code === 'CAPABILITY_INPUT_INVALID'
      && /at most 256 characters/i.test(String(canonicalExpectTooLong.json?.error || ''))
      && noLeak(canonicalExpectTooLong),
    JSON.stringify(canonicalExpectTooLong.json || {}));
  const canonicalUnknownQuery = await req('GET', `/api/agent/runtime-debugger?${new URLSearchParams({ expect: 'marker:never-seen', modId: hostileRuntimeAlias })}`, SESSION_TOKEN, undefined, {
    workspaceId: SECOND_WORKSPACE_ID,
    clientId: SECOND_CLIENT_ID,
  });
  ok('canonical_runtime_debugger_rejects_non_expect_query_authority',
    canonicalUnknownQuery.status === 400
      && canonicalUnknownQuery.json?.code === 'CAPABILITY_INPUT_INVALID'
      && /does not accept: modId/i.test(String(canonicalUnknownQuery.json?.error || ''))
      && noLeak(canonicalUnknownQuery),
    JSON.stringify(canonicalUnknownQuery.json || {}));

  const canonicalNoAuth = await req('GET', canonicalRuntimePath, null, undefined, { workspaceId: SECOND_WORKSPACE_ID });
  const canonicalMissingWorkspace = await req('GET', canonicalRuntimePath, SESSION_TOKEN, undefined, { workspaceId: '' });
  const canonicalUnknownWorkspace = await req('GET', canonicalRuntimePath, SESSION_TOKEN, undefined, { workspaceId: 'ws_ffffffffffffffffffffffff' });
  const canonicalBoundMismatch = await req('GET', canonicalRuntimePath, readKey, undefined, { workspaceId: SECOND_WORKSPACE_ID });
  ok('canonical_runtime_debugger_requires_authentication',
    canonicalNoAuth.status === 401 && noLeak(canonicalNoAuth), JSON.stringify(canonicalNoAuth.json || {}));
  ok('canonical_runtime_debugger_missing_workspace_fails_named',
    canonicalMissingWorkspace.status === 400 && canonicalMissingWorkspace.json?.code === 'WORKSPACE_ID_REQUIRED' && noLeak(canonicalMissingWorkspace),
    JSON.stringify(canonicalMissingWorkspace.json || {}));
  ok('canonical_runtime_debugger_unknown_workspace_fails_named',
    canonicalUnknownWorkspace.status === 404 && canonicalUnknownWorkspace.json?.code === 'WORKSPACE_NOT_FOUND' && noLeak(canonicalUnknownWorkspace),
    JSON.stringify(canonicalUnknownWorkspace.json || {}));
  ok('canonical_runtime_debugger_bound_workspace_mismatch_fails_named',
    canonicalBoundMismatch.status === 403 && canonicalBoundMismatch.json?.code === 'WORKSPACE_BINDING_MISMATCH' && noLeak(canonicalBoundMismatch),
    JSON.stringify(canonicalBoundMismatch.json || {}));

  const runtimeOmissionMint = await mkKey('read', {
    label: 'route-int-runtime-omission',
    authorityMode: 'exact',
    capabilityIdentities: ['readiness.read@1'],
    allowedEffects: ['read', 'analyze'],
  });
  const runtimeEffectMint = await mkKey('read', {
    label: 'route-int-runtime-effect-denied',
    authorityMode: 'exact',
    capabilityIdentities: ['runtime.debug.read@1'],
    allowedEffects: ['read', 'analyze'],
  });
  const canonicalCapabilityOmission = await req('GET', canonicalRuntimePath, runtimeOmissionMint.token, undefined, { workspaceId: WORKSPACE_ID });
  const canonicalMissingEffect = await req('GET', canonicalRuntimePath, runtimeEffectMint.token, undefined, { workspaceId: WORKSPACE_ID });
  ok('canonical_runtime_debugger_omits_unselected_capability',
    canonicalCapabilityOmission.status === 403
      && canonicalCapabilityOmission.json?.authorityCode === 'CAPABILITY_NOT_GRANTED'
      && canonicalCapabilityOmission.json?.capabilityIdentity === 'runtime.debug.read@1'
      && noLeak(canonicalCapabilityOmission),
    JSON.stringify(canonicalCapabilityOmission.json || {}));
  ok('canonical_runtime_debugger_requires_all_declared_effects',
    canonicalMissingEffect.status === 403
      && canonicalMissingEffect.json?.authorityCode === 'CAPABILITY_EFFECT_DENIED'
      && JSON.stringify(canonicalMissingEffect.json?.disallowedEffects) === JSON.stringify(['audit-write', 'audit-retention-delete'])
      && noLeak(canonicalMissingEffect),
    JSON.stringify(canonicalMissingEffect.json || {}));

  const runtimeBriefMissingWorkspace = await req('GET', runtimeBriefPath, SESSION_TOKEN, undefined, { workspaceId: '' });
  const runtimeBriefUnknownWorkspace = await req('GET', runtimeBriefPath, SESSION_TOKEN, undefined, { workspaceId: 'ws_ffffffffffffffffffffffff' });
  const runtimeBriefBoundMismatch = await req('GET', runtimeBriefPath, readKey, undefined, { workspaceId: SECOND_WORKSPACE_ID });
  ok('runtime_debugger_brief_missing_workspace_identity_fails_named',
    runtimeBriefMissingWorkspace.status === 400 && runtimeBriefMissingWorkspace.json?.code === 'WORKSPACE_ID_REQUIRED',
    JSON.stringify(runtimeBriefMissingWorkspace.json || {}));
  ok('runtime_debugger_brief_unknown_workspace_fails_named',
    runtimeBriefUnknownWorkspace.status === 404 && runtimeBriefUnknownWorkspace.json?.code === 'WORKSPACE_NOT_FOUND',
    JSON.stringify(runtimeBriefUnknownWorkspace.json || {}));
  ok('runtime_debugger_brief_bound_mismatch_fails_named',
    runtimeBriefBoundMismatch.status === 403 && runtimeBriefBoundMismatch.json?.code === 'WORKSPACE_BINDING_MISMATCH',
    JSON.stringify(runtimeBriefBoundMismatch.json || {}));

  const runtimeSelftest = await req('GET', '/api/agent/runtime-debugger-selftest', null);
  const runtimeSelftestChecks = Array.isArray(runtimeSelftest.json?.checks) ? runtimeSelftest.json.checks : [];
  const runtimeSelftestCheckMap = new Map(runtimeSelftestChecks.map(check => [check?.name, check?.pass]));
  const criticalRuntimeSelftestChecks = [
    'hostile_query_mod_id_cannot_replace_exact_deployed_identity',
    'exact_real_line_renamed_workspace_is_active_engine_failure',
    '>256KiB_noise_retains_failure_after_restart',
    'file_io_signature_is_not_engine_failure',
    'zero_candidates_are_not_clean',
    'unavailable_log_is_not_clean_and_expected_is_unavailable',
    'corrupt_state_is_honestly_unavailable',
    'post_baseline_bytes_set_durable_freshness',
    'bounded_multi_megabyte_ingest_calls_are_capped',
  ];
  ok('runtime_debugger_selftest_route_is_registered_and_green',
    runtimeSelftest.status === 200
      && runtimeSelftest.json?.pass === true
      && runtimeSelftest.json?.allPassed === true
      && Number.isInteger(runtimeSelftest.json?.passed)
      && Number.isInteger(runtimeSelftest.json?.total)
      && runtimeSelftest.json.passed === runtimeSelftest.json.total
      && runtimeSelftest.json.total >= 22
      && runtimeSelftestChecks.length === runtimeSelftest.json.total
      && runtimeSelftestChecks.every(check => check?.pass === true),
    JSON.stringify({ status: runtimeSelftest.status, passed: runtimeSelftest.json?.passed, total: runtimeSelftest.json?.total }));
  ok('runtime_debugger_selftest_covers_critical_route_contracts',
    criticalRuntimeSelftestChecks.every(name => runtimeSelftestCheckMap.get(name) === true),
    JSON.stringify(Object.fromEntries(criticalRuntimeSelftestChecks.map(name => [name, runtimeSelftestCheckMap.get(name)]))));

  // B117/W2A: the manifest is the exact, versioned grant source. Prove each preset has
  // a real positive, exact denials carry stable policy evidence, and Studio-only routes
  // remain unreachable even to deploy keys.
  const authorityView = await req('GET', '/api/agent/keys', SESSION_TOKEN);
  const authorityHash = String(authorityView.json?.authority?.hash || '');
  ok('exact_authority_policy_is_discoverable',
    authorityView.status === 200 && authorityView.json?.authority?.version === 'forge.route-dispositions.v4' &&
    /^[a-f0-9]{64}$/.test(authorityHash) && authorityView.json?.authority?.existingKeysFollowCurrentPolicy === true,
    JSON.stringify(authorityView.json?.authority || {}));
  ok('key_management_exposes_custom_contract_options_without_public_capabilities',
    authorityView.json?.authority?.customAuthority?.includes('contract-only') &&
    Array.isArray(authorityView.json?.capabilityOptions)
      && sameCapabilityIds(authorityView.json.capabilityOptions.map(option => option.identity),
        expectedCapabilityIds.filter(id => !['schema.domains.list', 'schema.element.explain'].includes(id)).map(expectedCapabilityIdentity)) &&
    authorityView.json.capabilityOptions.every(option => !['schema.domains.list@1', 'schema.element.explain@1'].includes(option.identity)) &&
    Array.isArray(authorityView.json?.effectOptions) && authorityView.json.effectOptions.includes('spend'),
    JSON.stringify({ options: authorityView.json?.capabilityOptions?.length, effects: authorityView.json?.effectOptions }));

  const effectiveIds = response => response.json?.capability_contract?.capabilities?.map(capability => capability.id);
  const effectiveHashIsValid = response => {
    if (!response.json || typeof response.json !== 'object') return false;
    const unsigned = { ...response.json };
    delete unsigned.authority_hash;
    return response.json.authority_hash === crypto.createHash('sha256').update(stableStringify(unsigned)).digest('hex');
  };
  const keyStoreBeforeDiscovery = fs.readFileSync(agentKeysFile);
  const publicEffective = await req('GET', '/api/agent/capabilities/effective', null);
  const bogusEffective = await req('GET', '/api/agent/capabilities/effective', `x4fk_${'f'.repeat(64)}`);
  const studioEffective = await req('GET', '/api/agent/capabilities/effective', SESSION_TOKEN);
  const readEffective = await req('GET', '/api/agent/capabilities/effective', readKey);
  const writeEffective = await req('GET', '/api/agent/capabilities/effective', writeKey);
  const deployEffective = await req('GET', '/api/agent/capabilities/effective', deployKey);
  await sleep(25);
  const keyStoreAfterDiscovery = fs.readFileSync(agentKeysFile);
  ok('effective_discovery_is_protected_and_studio_sees_full_contract', publicEffective.status === 401 && bogusEffective.status === 401 &&
    studioEffective.status === 200 && studioEffective.json?.actor?.kind === 'studio' &&
    sameCapabilityIds(effectiveIds(studioEffective), expectedCapabilityIds) && effectiveHashIsValid(studioEffective),
  JSON.stringify({ public: publicEffective.json, bogus: bogusEffective.json, studio: { actor: studioEffective.json?.actor, ids: effectiveIds(studioEffective) } }));
  for (const [name, response, scope, expectedIds] of [
    ['read', readEffective, 'read', ['ai.usage.read', 'contracts.derive', 'contracts.glue.preview', 'contracts.registry.read', 'diagnostics.quick.fixes', 'expression.check', 'expression.inspect', 'expression.suggest', 'extensions.conflicts.analyze', 'extensions.dependencies.analyze', 'extensions.file.read', 'extensions.overrides.analyze', 'help.bug.report', 'help.knowledge.read', 'history.list', 'history.raw.read',
      'patch.audit.read', 'patch.base.read', 'patch.diff.simulate', 'patch.targets.list', 'patch.xpath.complete', 'patch.xpath.synthesize', 'pattern.library.export', 'pattern.library.search', 'performance.collect', 'performance.profile', 'performance.read', 'project.brief.read', 'project.proof.read', 'project.symbols.search', 'project.xml.references', 'readiness.read',
      'reference.aiscripts.read', 'reference.coverage.read', 'reference.file.read', 'reference.galaxy.read', 'reference.manifest.list', 'reference.objects.search', 'reference.override.orders.read', 'reference.status.read', 'reference.suggest', 'release.artifact.verify', 'rules.suppression.prepare',
      'runtime.bridge.read', 'runtime.control.read', 'runtime.cue.telemetry', 'runtime.debug.read', 'runtime.gamelog.read', 'runtime.health.read', 'runtime.log.diagnose', 'runtime.probe.preview', 'runtime.state.read', 'schema.domain.inspect', 'schema.domains.list', 'schema.element.explain', 'session.lease.read', 'studio.preferences.read', 'text.lookup', 'ui.lua.preview', 'ui.lua.snippets.read', 'ui.vanilla.harvest', 'validation.last.read', 'workspace.domain.read', 'workspace.graph.critic', 'workspace.graph.explain', 'workspace.graph.simulate', 'workspace.nodes.diagnose', 'workspace.read', 'workspace.roundtrip.check']],
    ['write', writeEffective, 'write', ['ai.usage.read', 'contracts.derive', 'contracts.glue.preview', 'contracts.registry.read', 'diagnostics.quick.fixes', 'expression.check', 'expression.inspect', 'expression.suggest', 'extensions.conflicts.analyze', 'extensions.dependencies.analyze', 'extensions.file.read', 'extensions.overrides.analyze', 'help.bug.report', 'help.knowledge.read', 'history.list', 'history.raw.read', 'patch.audit.read', 'patch.base.read', 'patch.diff.simulate', 'patch.targets.list', 'patch.xpath.complete', 'patch.xpath.synthesize', 'pattern.library.export', 'pattern.library.receipt', 'pattern.library.record', 'pattern.library.revert', 'pattern.library.search', 'pattern.library.sync', 'project.validate',
      'performance.collect', 'performance.profile', 'performance.read', 'project.brief.read', 'project.proof.read', 'project.symbols.search', 'project.xml.references',
      'readiness.read', 'reference.aiscripts.read', 'reference.coverage.read', 'reference.file.read', 'reference.galaxy.read', 'reference.manifest.list', 'reference.objects.search', 'reference.override.orders.read', 'reference.status.read', 'reference.suggest', 'release.artifact.verify', 'rules.suppression.prepare',
      'runtime.bridge.read', 'runtime.control.read', 'runtime.cue.telemetry', 'runtime.debug.read', 'runtime.gamelog.read', 'runtime.health.read', 'runtime.log.diagnose', 'runtime.probe.preview', 'runtime.state.read', 'schema.domain.inspect', 'schema.domains.list', 'schema.element.explain', 'session.lease.manage', 'session.lease.read', 'studio.preferences.read', 'text.lookup', 'ui.lua.preview', 'ui.lua.snippets.read', 'ui.vanilla.harvest', 'validation.last.read', 'workspace.compile', 'workspace.compile.result', 'workspace.domain.read', 'workspace.graph.critic', 'workspace.graph.explain', 'workspace.graph.simulate', 'workspace.nodes.diagnose', 'workspace.read', 'workspace.roundtrip.check']],
    ['deploy', deployEffective, 'deploy', expectedCapabilityIds.filter(id => !id.startsWith('configuration.') && !id.startsWith('deploy.') && !id.startsWith('bulk.transform.') && !id.startsWith('files.') && !id.startsWith('snapshots.') && !id.startsWith('release.steam.') && ![
      'history.revert', 'performance.native.collect', 'performance.native.read', 'performance.native.stop', 'project.ai.navigation', 'project.md.navigation', 'project.md.rename', 'release.nexus.prepare', 'reviews.warning.revoke', 'rules.suppression.apply', 'workspace.domain.write', 'workspace.mod.drift', 'workspace.mod.import',
    ].includes(id))],
  ]) {
    ok(`${name}_key_effective_capabilities_are_exact_and_hashed`, response.status === 200 &&
      response.json?.api_version === '2026-08-01.agent-effective.v1' &&
      response.json?.authority_schema_version === 'forge.agent-capability-authority.v1' &&
      response.json?.actor?.scope === scope && response.json?.actor?.workspaceId === WORKSPACE_ID &&
      response.json?.route_policy?.version === 'forge.route-dispositions.v4' &&
      response.json?.route_policy?.hash === authorityHash && response.json?.constraint === null &&
      sameCapabilityIds(effectiveIds(response), expectedIds) && effectiveHashIsValid(response),
    JSON.stringify({ status: response.status, actor: response.json?.actor, ids: effectiveIds(response), hash: response.json?.authority_hash }));
    ok(`${name}_effective_discovery_leaks_no_credential_material`,
      !String(response.raw || '').includes('x4fk_') && !String(response.raw || '').includes('tokenHash') && !String(response.raw || '').includes('hashPrefix'));
  }
  const checkedExpression = await req('POST', '/api/agent/expressions/check', readKey, { expression: '1 + 2' });
  capabilityResponses.set('expression.check', checkedExpression);
  ok('expression_capability_read_key_checks_actual_unsaved_expression', checkedExpression.status === 200
    && checkedExpression.json?.ok === true && checkedExpression.json?.legal === true
    && checkedExpression.json?.expression === '1 + 2' && checkedExpression.json?.problems?.length === 0,
    JSON.stringify(checkedExpression.json));
  const invalidExpressionBody = await req('POST', '/api/agent/expressions/check', readKey,
    { expression: '1 + 2', unexpected: true });
  ok('expression_capability_rejects_undeclared_input', invalidExpressionBody.status === 400
    && invalidExpressionBody.json?.code === 'CAPABILITY_INPUT_INVALID', JSON.stringify(invalidExpressionBody.json));
  ok('effective_discovery_does_not_increment_key_use_or_rewrite_store',
    Buffer.compare(keyStoreBeforeDiscovery, keyStoreAfterDiscovery) === 0,
    `before=${crypto.createHash('sha256').update(keyStoreBeforeDiscovery).digest('hex')} after=${crypto.createHash('sha256').update(keyStoreAfterDiscovery).digest('hex')}`);
  ok('read_write_deploy_effective_sets_are_monotonic',
    effectiveIds(readEffective).every(id => effectiveIds(writeEffective).includes(id)) &&
    effectiveIds(writeEffective).every(id => effectiveIds(deployEffective).includes(id)));

  const inspectExpressionInput = { expression: '$f.id', variableTypes: { $f: 'faction' } };
  const statelessInspection = { workspaceId: '', operationId: null };
  const checkerOnly = await mkKey('read', {
    label: 'route-int-check-expression-only', authorityMode: 'exact',
    capabilityIdentities: ['expression.check@1'], allowedEffects: ['read', 'analyze'],
  });
  const inspectorOnly = await mkKey('read', {
    label: 'route-int-inspect-expression-only', authorityMode: 'exact',
    capabilityIdentities: ['expression.inspect@1'], allowedEffects: ['read', 'analyze'],
  });
  const inspectLedger = path.join(dataDir, 'history', 'ledger.jsonl');
  const readInspectLedger = () => fs.existsSync(inspectLedger) ? fs.readFileSync(inspectLedger) : Buffer.alloc(0);
  const inspectWorkspaceBefore = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const inspectLedgerBefore = readInspectLedger();
  const inspectReceiptsBefore = stableStringify(actionReceiptFiles());
  const inspectedExpression = await req('POST', expressionInspectRoute, readKey, inspectExpressionInput, statelessInspection);
  capabilityResponses.set('expression.inspect', inspectedExpression);
  ok('expression_inspect_resolves_a_typed_path_without_workspace_or_operation',
    inspectedExpression.status === 200 && inspectedExpression.json?.status === 'resolved'
      && inspectedExpression.json?.expression === inspectExpressionInput.expression
      && inspectedExpression.json?.steps?.length > 0 && inspectedExpression.json?.resultType === 'string',
    JSON.stringify(inspectedExpression.json));
  const checkerExact = await req('POST', '/api/agent/expressions/check', checkerOnly.token, { expression: '1 + 2' }, statelessInspection);
  const inspectDenied = await req('POST', expressionInspectRoute, checkerOnly.token, inspectExpressionInput, statelessInspection);
  ok('expression_check_exact_grant_remains_usable_and_cannot_inspect',
    checkerOnly.response.status === 200 && !!checkerOnly.token && checkerExact.status === 200 && checkerExact.json?.legal === true
      && inspectDenied.status === 403 && inspectDenied.json?.authorityCode === 'CAPABILITY_NOT_GRANTED'
      && inspectDenied.json?.capabilityIdentity === 'expression.inspect@1');
  const inspectorExact = await req('POST', expressionInspectRoute, inspectorOnly.token, inspectExpressionInput, statelessInspection);
  const checkDenied = await req('POST', '/api/agent/expressions/check', inspectorOnly.token, { expression: '1 + 2' }, statelessInspection);
  ok('expression_inspect_exact_grant_cannot_check',
    inspectorOnly.response.status === 200 && !!inspectorOnly.token && inspectorExact.status === 200
      && stableStringify(inspectorExact.json) === stableStringify(inspectedExpression.json)
      && checkDenied.status === 403 && checkDenied.json?.authorityCode === 'CAPABILITY_NOT_GRANTED'
      && checkDenied.json?.capabilityIdentity === 'expression.check@1');
  const unknownReceiver = await req('POST', expressionInspectRoute, readKey, { expression: '$f.id' }, statelessInspection);
  ok('expression_inspect_preserves_unknown_receiver_without_a_result_type',
    unknownReceiver.status === 200 && unknownReceiver.json?.status === 'unknown-receiver'
      && unknownReceiver.json?.resultType === undefined);
  const inspectedWrongWorkspace = await req('POST', expressionInspectRoute, readKey, inspectExpressionInput,
    { workspaceId: SECOND_WORKSPACE_ID, operationId: null });
  const inspectedAnonymous = await req('POST', expressionInspectRoute, null, inspectExpressionInput, statelessInspection);
  ok('expression_inspect_refuses_anonymous_and_mismatched_workspace',
    inspectedAnonymous.status === 401 && inspectedWrongWorkspace.status === 403
      && inspectedWrongWorkspace.json?.code === 'WORKSPACE_BINDING_MISMATCH');
  for (const [name, body] of [
    ['array_body', []], ['unknown_field', { ...inspectExpressionInput, unexpected: true }],
    ['whitespace_only', { expression: '  ' }], ['oversize_expression', { expression: '1'.repeat(4097) }],
    ['invalid_hint_value', { ...inspectExpressionInput, variableTypes: { $f: 3 } }],
  ]) {
    const refused = await req('POST', expressionInspectRoute, readKey, body, statelessInspection);
    ok(`expression_inspect_rejects_${name}`, refused.status === 400 && refused.json?.code === 'CAPABILITY_INPUT_INVALID');
  }
  const inspectWorkspaceAfter = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  ok('expression_inspect_leaves_workspace_receipts_and_history_unchanged',
    inspectWorkspaceBefore.status === 200 && inspectWorkspaceAfter.status === 200
      && workspaceStateFingerprint(inspectWorkspaceAfter) === workspaceStateFingerprint(inspectWorkspaceBefore)
      && stableStringify(actionReceiptFiles()) === inspectReceiptsBefore
      && inspectLedgerBefore.equals(readInspectLedger()));

  const textLookupInput = { page: 926401, id: 1, language: 44, scope: 'reference' };
  const lookupWithoutOperation = (token, body, options) => req('POST', textLookupRoute, token, body, {
    operationId: null, ...options,
  });
  const lookupWithoutTextCorpus = await lookupWithoutOperation(readKey, textLookupInput);
  ok('text_lookup_without_text_corpus_reports_incomplete_coverage',
    lookupWithoutTextCorpus.status === 200 && lookupWithoutTextCorpus.json?.status === 'unavailable'
      && lookupWithoutTextCorpus.json?.reason === 'incomplete-coverage');
  const anonymousLookup = await lookupWithoutOperation(null, textLookupInput);
  const missingWorkspaceLookup = await lookupWithoutOperation(readKey, textLookupInput, { workspaceId: '' });
  const crossWorkspaceLookup = await lookupWithoutOperation(readKey, { ...textLookupInput, scope: 'workspace' },
    { workspaceId: SECOND_WORKSPACE_ID });
  ok('text_lookup_requires_auth_and_rejects_missing_or_cross_workspace',
    anonymousLookup.status === 401
      && missingWorkspaceLookup.status === 400 && missingWorkspaceLookup.json?.code === 'WORKSPACE_ID_REQUIRED'
      && crossWorkspaceLookup.status === 403 && crossWorkspaceLookup.json?.code === 'WORKSPACE_BINDING_MISMATCH');
  for (const [name, invalidFields] of [
    ['page_string', { page: '926401' }], ['negative_id', { id: -1 }],
    ['fractional_language', { language: 44.5 }], ['invalid_scope', { scope: 'both' }],
    ['caller_path', { path: 't/forbidden.xml' }],
  ]) {
    const lookup = await lookupWithoutOperation(readKey, { ...textLookupInput, ...invalidFields });
    ok(`text_lookup_rejects_${name}`, lookup.status === 400 && lookup.json?.code === 'CAPABILITY_INPUT_INVALID');
  }
  const lookupTextDirectory = path.join(referenceRoot, 't');
  const lookupTextFile = path.join(lookupTextDirectory, '0001-L044.xml');
  fs.mkdirSync(lookupTextDirectory);
  try {
    fs.writeFileSync(lookupTextFile, '<language id="44"><page id="926401"><t id="1">Route {926401,2}</t><t id="2">reference</t></page></language>');
    const referenceLookup = await lookupWithoutOperation(readKey, textLookupInput);
    capabilityResponses.set('text.lookup', referenceLookup);
    const missingLookup = await lookupWithoutOperation(readKey, { ...textLookupInput, id: 99 });
    const workspaceLookup = await lookupWithoutOperation(readKey, { ...textLookupInput, scope: 'workspace' });
    ok('text_lookup_reference_expands_a_literal_and_reports_provenance',
      referenceLookup.status === 200 && referenceLookup.json?.status === 'found'
        && referenceLookup.json?.authored === 'Route {926401,2}' && referenceLookup.json?.text === 'Route reference'
        && referenceLookup.json?.selectedLanguage === 44 && referenceLookup.json?.source?.file === 't/0001-L044.xml');
    ok('text_lookup_distinguishes_missing_and_does_not_fall_back_to_reference',
      missingLookup.status === 200 && missingLookup.json?.status === 'missing'
        && workspaceLookup.status === 200 && workspaceLookup.json?.scope === 'workspace'
        && ['missing', 'unavailable'].includes(workspaceLookup.json?.status) && workspaceLookup.json?.text === undefined);
  } finally {
    if (fs.existsSync(lookupTextFile)) fs.unlinkSync(lookupTextFile);
    fs.rmdirSync(lookupTextDirectory);
  }

  // #100/#103: canonical analysis outputs need real HTTP witnesses in this gate.
  const analysisWorkspaceBefore = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const analysisReceiptFilesBefore = actionReceiptFiles();
  const analysisTreesBefore = [safeWorkspace, gameRoot, referenceRoot]
    .map(root => ({ root, hash: regularTreeHash(root) }));
  const analysisBackendStatus = await req('GET', '/api/agent/status', SESSION_TOKEN);
  const analysisBackendPid = analysisBackendStatus.json?.environment?.pid;
  const performanceRead = await req('GET', '/api/agent/performance', readKey);
  capabilityResponses.set('performance.read', performanceRead);
  ok('performance_read_is_owned_bounded_and_default_off',
    analysisBackendStatus.status === 200 && Number.isSafeInteger(analysisBackendPid) && analysisBackendPid > 0
      && performanceRead.status === 200 && performanceRead.json?.ok === true
      && performanceRead.json?.schemaVersion === 'forge.performance.report.v1'
      && performanceRead.json?.backend?.producer?.component === 'backend'
      && performanceRead.json?.backend?.producer?.scope === 'owned-process'
      && performanceRead.json?.backend?.producer?.pid === analysisBackendPid
      && performanceRead.json?.backend?.enabled === false
      && performanceRead.json?.control?.collectionActive === false
      && performanceRead.json?.control?.profileActive === false
      && performanceRead.json?.control?.profilingEnabled === true
      && performanceRead.json?.control?.ownedTimerCount === 0
      && performanceRead.json?.coverage?.native === 'unavailable-not-wired',
    `status=${performanceRead.status}`);
  // BEGIN actual standalone native capability output fixtures.
  // These valid closed IDs address no host; unavailable reports must stay honest.
  const nativeNoHostIdentity = {
    expectedBackendInstanceId: 'route_native_backend_fixture', expectedNativeInstanceId: 'route_native_host_fixture',
  };
  const nativePerformanceRead = await req('GET', '/api/agent/performance/native', SESSION_TOKEN);
  const nativePerformanceCollection = await req('POST', '/api/agent/performance/native/collection', SESSION_TOKEN,
    { ...nativeNoHostIdentity, durationMs: 1000, intervalMs: 1000, eventLoopDelay: false });
  const nativePerformanceStop = await req('POST', '/api/agent/performance/native/stop', SESSION_TOKEN,
    { ...nativeNoHostIdentity, captureId: 'route_native_capture_fixture' });
  for (const [id, operation, response] of [
    ['performance.native.read', 'read', nativePerformanceRead],
    ['performance.native.collect', 'start', nativePerformanceCollection],
    ['performance.native.stop', 'stop', nativePerformanceStop],
  ]) {
    capabilityResponses.set(id, response);
    ok(`native_performance_${operation}_reports_absent_host_without_capture`,
      response.status === (operation === 'read' ? 200 : 503)
        && response.json?.schemaVersion === 'forge.native-performance.report.v1' && response.json?.operation === operation
        && response.json?.availability === 'unavailable' && response.json?.unavailableReason === 'transport-absent'
        && response.json?.ownership === 'none' && response.json?.status === null
        && (operation === 'read' ? response.json?.ok === true && !Object.hasOwn(response.json, 'code')
          : response.json?.ok === false && response.json?.code === 'NATIVE_PERFORMANCE_UNAVAILABLE'),
      JSON.stringify({ status: response.status, report: response.json }));
    if (operation !== 'read') {
      assertCapabilityOutput(id, { ...response, status: 200 }, `native_performance_${operation}_oracle_rejects_wrong_http_status`);
      for (const [name, field, value] of [
        ['wrong_code', 'code', 'NATIVE_PERFORMANCE_START_FAILED'],
        ['wrong_operation', 'operation', 'read'],
        ['wrong_reason', 'unavailableReason', 'contract-invalid'],
        ['wrong_ownership', 'ownership', 'operator'],
        ['non_null_status', 'status', { snapshot: { unexpected: true } }],
      ]) {
        assertCapabilityOutput(id, { ...response, json: { ...response.json, [field]: value } },
          `native_performance_${operation}_oracle_rejects_${name}`);
      }
    }
  }
  const performanceAfterNativeRefusals = await req('GET', '/api/agent/performance', readKey);
  ok('native_performance_absent_host_controls_preserve_backend_default_off',
    performanceAfterNativeRefusals.status === 200 && performanceAfterNativeRefusals.json?.backend?.enabled === false
      && performanceAfterNativeRefusals.json?.backend?.producer?.pid === analysisBackendPid
      && performanceAfterNativeRefusals.json?.control?.collectionActive === false
      && performanceAfterNativeRefusals.json?.control?.profileActive === false
      && performanceAfterNativeRefusals.json?.control?.ownedTimerCount === 0
      && performanceAfterNativeRefusals.json?.control?.failedTimerCount === 0
      && performanceAfterNativeRefusals.json?.control?.eventLoopDelayMonitoring === false
      && ['collectionStartedAtUnixMs', 'collectionExpiresAtUnixMs', 'profileCapturesStarted', 'profileCapturesSucceeded',
        'profileCapturesFailed', 'collectionCleanupUnconfirmed', 'profileCleanupUnconfirmed', 'abortListenerCleanupUnconfirmed'].every(field =>
        Object.hasOwn(performanceRead.json?.control || {}, field)
          && Object.hasOwn(performanceAfterNativeRefusals.json?.control || {}, field)
          && performanceAfterNativeRefusals.json.control[field] === performanceRead.json.control[field]),
    JSON.stringify({ status: performanceAfterNativeRefusals.status, control: performanceAfterNativeRefusals.json?.control }));
  // END actual standalone native capability output fixtures.
  const xmlReferenceProject = {
    id: 'route_reference_fixture', name: 'Route reference fixture', files: [
      { path: 'index/macros.xml', content: '<index><entry name="route_reference_macro" value="assets/route_reference_macro"/></index>' },
      { path: 'assets/route_reference_macro.xml', content: '<macros><macro name="route_reference_macro"/></macros>' },
    ],
  };
  const xmlReferenceBody = {
    project: xmlReferenceProject, focus: { origin: 'project', path: 'index/macros.xml' },
    maxDepth: 2, maxNodes: 2, maxEdges: 2, includeSource: false,
  };
  for (const [method, route, body] of [
    ['GET', '/api/agent/performance', undefined],
    ['POST', '/api/agent/performance/collection', { durationMs: 1000, intervalMs: 1000, eventLoopDelay: false }],
    ['POST', '/api/agent/performance/profile', { durationMs: 100, samplingIntervalMicros: 1000, maxFunctions: 1 }],
    ['POST', '/api/agent/project/xml-references', xmlReferenceBody],
  ]) {
    const denied = await req(method, route, null, body);
    ok(`analysis_anonymous_401_${route.split('/').pop()}`, denied.status === 401,
      `status=${denied.status}`);
  }
  for (const [route, body] of [
    ['/api/agent/performance/collection', { durationMs: 999 }],
    ['/api/agent/performance/profile', { durationMs: 99 }],
    ['/api/agent/project/xml-references', { ...xmlReferenceBody, maxNodes: 0 }],
  ]) {
    const invalid = await req('POST', route, readKey, body);
    const invalidInputRejected = route.startsWith('/api/agent/performance/')
      ? invalid.status === 400 && invalid.json?.ok === false && invalid.json?.success === false
        && invalid.json?.category === 'request-invalid' && invalid.json?.code === 'PROJECT_INPUT_INVALID'
        && typeof invalid.json?.error === 'string' && invalid.json.error.length > 0
      : isProjectInputRefusal(invalid);
    ok(`analysis_invalid_input_400_${route.split('/').pop()}`, invalidInputRejected,
      JSON.stringify({ status: invalid.status, ok: invalid.json?.ok, success: invalid.json?.success,
        category: invalid.json?.category, code: invalid.json?.code, error: invalid.json?.error,
        modId: invalid.json?.modId, sourceHashScope: invalid.json?.sourceHashScope }));
  }
  const performanceAfterRefusals = await req('GET', '/api/agent/performance', readKey);
  const unchangedControlFields = [
    'collectionActive', 'collectionStartedAtUnixMs', 'collectionExpiresAtUnixMs',
    'profileActive', 'profileCapturesStarted', 'profileCapturesSucceeded', 'profileCapturesFailed',
    'ownedTimerCount', 'failedTimerCount', 'eventLoopDelayMonitoring', 'collectionCleanupUnconfirmed',
    'profileCleanupUnconfirmed', 'abortListenerCleanupUnconfirmed',
  ];
  ok('analysis_refusals_do_not_start_or_mutate_producers',
    performanceAfterRefusals.status === 200 && unchangedControlFields.every(field =>
      Object.hasOwn(performanceRead.json?.control || {}, field)
        && Object.hasOwn(performanceAfterRefusals.json?.control || {}, field)
        && performanceAfterRefusals.json.control[field] === performanceRead.json.control[field]));
  const analysisWorkspaceAfterRefusals = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  ok('analysis_refusals_preserve_workspace_receipts_and_source_trees',
    analysisWorkspaceBefore.status === 200 && analysisWorkspaceAfterRefusals.status === 200
      && analysisWorkspaceAfterRefusals.json?.workspaceHash === analysisWorkspaceBefore.json?.workspaceHash
      && analysisWorkspaceAfterRefusals.json?.snapshotHash === analysisWorkspaceBefore.json?.snapshotHash
      && stableStringify(actionReceiptFiles()) === stableStringify(analysisReceiptFilesBefore)
      && analysisTreesBefore.every(({ root, hash }) => regularTreeHash(root) === hash));
  const performanceCollection = await req('POST', '/api/agent/performance/collection', readKey,
    { durationMs: 1000, intervalMs: 1000, eventLoopDelay: false });
  capabilityResponses.set('performance.collect', performanceCollection);
  ok('performance_collection_starts_only_the_bounded_owned_backend',
    performanceCollection.status === 200 && performanceCollection.json?.ok === true
      && performanceCollection.json?.control?.collectionActive === true
      && performanceCollection.json?.control?.intervalMs === 1000
      && performanceCollection.json?.control?.collectionExpiresAtUnixMs
        - performanceCollection.json?.control?.collectionStartedAtUnixMs === 1000
      && performanceCollection.json?.control?.eventLoopDelayMonitoring === false
      && performanceCollection.json?.control?.profileActive === false
      && performanceCollection.json?.backend?.enabled === true
      && performanceCollection.json?.backend?.producer?.pid === analysisBackendPid,
    `status=${performanceCollection.status}`);
  const collectionCleanupDeadline = Date.now() + 5000;
  let collectionCleanup;
  do {
    collectionCleanup = await req('GET', '/api/agent/performance', readKey);
    if (collectionCleanup.status === 200 && collectionCleanup.json?.control?.collectionActive === false
      && collectionCleanup.json?.control?.ownedTimerCount === 0) break;
    await sleep(100);
  } while (Date.now() < collectionCleanupDeadline);
  ok('performance_collection_expires_with_confirmed_cleanup',
    collectionCleanup.status === 200 && collectionCleanup.json?.backend?.enabled === false
      && collectionCleanup.json?.control?.collectionActive === false
      && collectionCleanup.json?.control?.ownedTimerCount === 0
      && collectionCleanup.json?.control?.failedTimerCount === 0
      && collectionCleanup.json?.control?.eventLoopDelayMonitoring === false
      && collectionCleanup.json?.control?.collectionCleanupUnconfirmed === false);
  const performanceProfile = await req('POST', '/api/agent/performance/profile', readKey,
    { durationMs: 100, samplingIntervalMicros: 1000, maxFunctions: 1 });
  capabilityResponses.set('performance.profile', performanceProfile);
  ok('performance_profile_returns_an_actual_bounded_backend_summary',
    performanceProfile.status === 200 && performanceProfile.json?.ok === true
      && performanceProfile.json?.schemaVersion === 'forge.cpu-profile.v1'
      && performanceProfile.json?.producer?.pid === analysisBackendPid
      && performanceProfile.json?.producer?.scope === 'owned-process'
      && performanceProfile.json?.requestedDurationMs === 100
      && performanceProfile.json?.samplingIntervalMicros === 1000
      && Array.isArray(performanceProfile.json?.functions)
      && performanceProfile.json.functions.length <= 1
      && performanceProfile.json?.coverage?.process === 'current-backend-only'
      && performanceProfile.json?.coverage?.rawProfile === 'not-returned-or-persisted',
    `status=${performanceProfile.status}`);
  const performanceAfterProfile = await req('GET', '/api/agent/performance', readKey);
  ok('performance_profile_settles_with_confirmed_cleanup',
    performanceAfterProfile.status === 200 && performanceAfterProfile.json?.control?.profileActive === false
      && performanceAfterProfile.json?.control?.collectionActive === false
      && performanceAfterProfile.json?.control?.profileCleanupUnconfirmed === false
      && performanceAfterProfile.json?.control?.abortListenerCleanupUnconfirmed === false
      && performanceAfterProfile.json?.control?.ownedTimerCount === 0
      && performanceAfterProfile.json?.control?.failedTimerCount === 0
      && performanceAfterProfile.json?.control?.profileCapturesStarted === performanceRead.json?.control?.profileCapturesStarted + 1
      && performanceAfterProfile.json?.control?.profileCapturesSucceeded === performanceRead.json?.control?.profileCapturesSucceeded + 1
      && performanceAfterProfile.json?.control?.profileCapturesFailed === performanceRead.json?.control?.profileCapturesFailed);
  const xmlReferences = await req('POST', '/api/agent/project/xml-references', readKey, xmlReferenceBody);
  capabilityResponses.set('project.xml.references', xmlReferences);
  ok('xml_reference_capability_resolves_the_actual_inline_file_edge',
    xmlReferences.status === 200 && xmlReferences.json?.ok === true
      && xmlReferences.json?.schemaVersion === 'forge.xml-reference-map.v1'
      && xmlReferences.json?.context?.inputMode === 'inline-project'
      && xmlReferences.json?.context?.workspaceId === undefined
      && xmlReferences.json?.coverage?.scannedProjectFiles === 2
      && xmlReferences.json?.coverage?.truncated === false
      && xmlReferences.json?.preview === undefined
      && xmlReferences.json?.edges?.some(edge => edge.kind === 'index-file'
        && edge.symbol === 'route_reference_macro' && edge.status === 'resolved'
        && edge.sourceId === 'project:index/macros.xml'
        && edge.targetIds?.length === 1 && edge.targetIds[0] === 'project:assets/route_reference_macro.xml'),
    JSON.stringify({ status: xmlReferences.status, ok: xmlReferences.json?.ok,
      schemaVersion: xmlReferences.json?.schemaVersion,
      inputMode: xmlReferences.json?.context?.inputMode, workspaceId: xmlReferences.json?.context?.workspaceId,
      scannedProjectFiles: xmlReferences.json?.coverage?.scannedProjectFiles,
      truncated: xmlReferences.json?.coverage?.truncated, reasons: xmlReferences.json?.coverage?.reasons,
      limits: { maxDepth: xmlReferences.json?.coverage?.limits?.maxDepth,
        maxNodes: xmlReferences.json?.coverage?.limits?.maxNodes, maxEdges: xmlReferences.json?.coverage?.limits?.maxEdges },
      previewPresent: xmlReferences.json?.preview !== undefined,
      edges: xmlReferences.json?.edges?.map(edge => ({ kind: edge.kind, symbol: edge.symbol,
        status: edge.status, sourceId: edge.sourceId, targetIds: edge.targetIds })) }));
  const mdNavRoute = '/api/agent/project/md-navigation';
  const mdCallerPath = 'md/Caller.bits.xml';
  const mdTargetPath = 'md/Provider-file.xml';
  const mdCaller = '<mdscript name="Caller"><cues><cue name="Run"><actions><signal_cue cue="md.Provider.Acquire"/></actions></cue></cues></mdscript>';
  const mdTarget = '<mdscript name="Provider"><cues><cue name="Acquire"/><cue name="Unused"/></cues></mdscript>';
  const mdNavigation = { project: { id: analysisWorkspaceBefore.json?.modId, name: 'Authored MD navigation', files: [
    { path: mdCallerPath, content: mdCaller }, { path: 'md\\Provider-file.xml', content: mdTarget }, { path: 't/0001.xml' },
  ] }, path: mdCallerPath, offset: mdCaller.indexOf('Acquire'), mode: 'definition' };
  const mdNavigationMint = await mkKey('read', {
    authorityMode: 'exact', capabilityIdentities: ['project.md.navigation@1'], allowedEffects: ['read', 'analyze'],
  });
  const unrelatedAnalysisMint = await mkKey('read', {
    authorityMode: 'exact', capabilityIdentities: ['project.xml.references@1'], allowedEffects: ['read', 'analyze'],
  });
  const mdNavigationKeyBefore = fs.readFileSync(agentKeysFile);
  const mdEffective = await req('GET', '/api/agent/capabilities/effective', mdNavigationMint.token);
  ok('md_navigation_effective_discovery_requires_the_exact_grant',
    mdEffective.status === 200 && effectiveIds(mdEffective)?.includes('project.md.navigation')
    && !effectiveIds(readEffective)?.includes('project.md.navigation')
    && !effectiveIds(deployEffective)?.includes('project.md.navigation') && effectiveHashIsValid(mdEffective));
  const mdNavigationResult = await req('POST', mdNavRoute, mdNavigationMint.token, mdNavigation, { operationId: null });
  capabilityResponses.set('project.md.navigation', mdNavigationResult);
  const mdNavHash = crypto.createHash('sha256').update(JSON.stringify([
    mdNavigation.project.id, mdNavigation.project.files.map(file => [file.path, file.content ?? null]),
  ])).digest('hex');
  const mdLocation = (file, text, word) => ({
    file, start: { line: 0, column: text.indexOf(word) }, end: { line: 0, column: text.indexOf(word) + word.length },
  });
  const mdDefinition = mdLocation(mdTargetPath, mdTarget, 'Acquire');
  const mdUse = mdLocation(mdCallerPath, mdCaller, 'Acquire');
  ok('md_navigation_uses_declared_script_and_exact_snapshot_hash', mdNavigationResult.status === 200
    && mdNavigationResult.json?.schemaVersion === 'forge.md-navigation.v1'
    && mdNavigationResult.json?.scope === 'authored-md-snapshot' && mdNavigationResult.json?.status === 'resolved'
    && mdNavigationResult.json?.workspaceId === WORKSPACE_ID && mdNavigationResult.json?.inputHash === mdNavHash
    && stableStringify(mdNavigationResult.json?.locations) === stableStringify([mdDefinition]), JSON.stringify(mdNavigationResult.json));
  const mdReferenceRequest = { ...mdNavigation, path: mdTargetPath, offset: mdTarget.indexOf('Acquire'),
    mode: 'references', includeDeclaration: true };
  const mdReferences = await req('POST', mdNavRoute, mdNavigationMint.token, mdReferenceRequest);
  const mdUnused = await req('POST', mdNavRoute, mdNavigationMint.token,
    { ...mdReferenceRequest, offset: mdTarget.indexOf('Unused'), includeDeclaration: false });
  const mdMissing = await req('POST', mdNavRoute, mdNavigationMint.token, { ...mdNavigation,
    project: { ...mdNavigation.project, files: [...mdNavigation.project.files, { path: 'md/Omitted.xml' }] },
  });
  ok('md_navigation_distinguishes_references_unused_declaration_and_absent_source',
    mdReferences.status === 200 && mdReferences.json?.status === 'resolved'
    && stableStringify(mdReferences.json?.locations) === stableStringify([mdUse, mdDefinition])
    && mdUnused.status === 200 && mdUnused.json?.status === 'resolved' && stableStringify(mdUnused.json?.locations) === '[]'
    && mdMissing.status === 200 && mdMissing.json?.status === 'unavailable' && mdMissing.json?.reason === 'source'
    && !mdMissing.json?.locations, JSON.stringify({ references: mdReferences.json, unused: mdUnused.json, missing: mdMissing.json }));
  const mdNavigationLegacy = await req('POST', mdNavRoute, readKey, mdNavigation, { operationId: null });
  const mdNavigationWrongGrant = await req('POST', mdNavRoute, unrelatedAnalysisMint.token, mdNavigation, { operationId: null });
  const mdNavigationGrantCannotReadGraph = await req('POST', '/api/agent/project/xml-references', mdNavigationMint.token, xmlReferenceBody);
  const mdNavigationDeniedAnonymous = await req('POST', mdNavRoute, null, mdNavigation, { operationId: null });
  const mdNavigationMissingWorkspace = await req('POST', mdNavRoute, mdNavigationMint.token, mdNavigation, { workspaceId: '' });
  const mdNavigationWrongWorkspace = await req('POST', mdNavRoute, mdNavigationMint.token, mdNavigation, { workspaceId: SECOND_WORKSPACE_ID });
  const mdNavigationWrongMod = await req('POST', mdNavRoute, mdNavigationMint.token,
    { ...mdNavigation, project: { ...mdNavigation.project, id: 'foreign_route_mod' } });
  ok('md_navigation_requires_its_own_grant_and_workspace',
    [mdNavigationLegacy, mdNavigationWrongGrant, mdNavigationGrantCannotReadGraph].every(response =>
      response.status === 403 && response.json?.authorityCode === 'CAPABILITY_NOT_GRANTED' && !response.json?.locations)
    && mdNavigationDeniedAnonymous.status === 401 && !mdNavigationDeniedAnonymous.json?.locations
    && mdNavigationMissingWorkspace.status === 400 && mdNavigationMissingWorkspace.json?.code === 'WORKSPACE_ID_REQUIRED'
    && mdNavigationWrongWorkspace.status === 403 && mdNavigationWrongWorkspace.json?.code === 'WORKSPACE_BINDING_MISMATCH'
    && !mdNavigationWrongWorkspace.json?.locations
    && mdNavigationWrongMod.status === 409 && mdNavigationWrongMod.json?.code === 'MD_NAVIGATION_WORKSPACE_MISMATCH'
    && !mdNavigationWrongMod.json?.locations);
  const mdOtherShape = await req('POST', mdNavRoute, mdNavigationMint.token, { ...mdNavigation, workspace: {} });
  const mdExcessFiles = await req('POST', mdNavRoute, mdNavigationMint.token, { ...mdNavigation,
    project: { ...mdNavigation.project, files: Array.from({ length: 513 }, (_, i) => ({ path: 't/snapshot-' + i + '.xml' })) },
  });
  const mdUnsafePath = await req('POST', mdNavRoute, mdNavigationMint.token, { ...mdNavigation,
    project: { ...mdNavigation.project, files: [...mdNavigation.project.files, { path: '../outside.xml' }] },
  });
  const mdInvalidOffset = await req('POST', mdNavRoute, mdNavigationMint.token, { ...mdNavigation, offset: -1 });
  ok('md_navigation_rejects_invalid_or_oversized_snapshots_without_using_key',
    [mdOtherShape, mdExcessFiles, mdUnsafePath, mdInvalidOffset].every(response => response.status === 400 && !response.json?.locations)
    && fs.readFileSync(agentKeysFile).equals(mdNavigationKeyBefore),
    JSON.stringify([mdOtherShape, mdExcessFiles, mdUnsafePath, mdInvalidOffset].map(response => [response.status, response.json?.code])));
  const aiNavRoute = '/api/agent/project/ai-navigation';
  const aiCallerPath = 'aiscripts/Route.NavCaller.xml';
  const aiTargetPath = 'aiscripts/Route.NavTarget.xml';
  const aiTargetName = 'Route.NavTarget';
  const aiCaller = '<aiscript name="Route.NavCaller"><attention min="unknown"><actions><!-- \u{1f680} --><run_script name="&apos;Route.NavTarget&apos;"/></actions></attention></aiscript>';
  const aiTarget = '<aiscript name="Route.NavTarget"><attention min="unknown"><actions/></attention></aiscript>';
  const aiNavigation = { project: { id: analysisWorkspaceBefore.json?.modId, name: 'Authored AI navigation', files: [
    { path: aiCallerPath, content: aiCaller }, { path: 'aiscripts\\Route.NavTarget.xml', content: aiTarget }, { path: 't/0001.xml' },
  ] }, path: aiCallerPath, offset: aiCaller.indexOf(aiTargetName), mode: 'definition' };
  const aiNavigationMint = await mkKey('read', {
    authorityMode: 'exact', capabilityIdentities: ['project.ai.navigation@1'], allowedEffects: ['read', 'analyze'],
  });
  const aiNavigationKeyBefore = fs.readFileSync(agentKeysFile);
  const aiEffective = await req('GET', '/api/agent/capabilities/effective', aiNavigationMint.token);
  ok('ai_navigation_effective_discovery_requires_the_exact_grant',
    aiEffective.status === 200 && effectiveIds(aiEffective)?.includes('project.ai.navigation')
    && !effectiveIds(aiEffective)?.includes('project.md.navigation') && !effectiveIds(mdEffective)?.includes('project.ai.navigation')
    && !effectiveIds(readEffective)?.includes('project.ai.navigation')
    && !effectiveIds(deployEffective)?.includes('project.ai.navigation') && effectiveHashIsValid(aiEffective));
  const aiNavRequest = (body, options = {}) => req('POST', aiNavRoute, aiNavigationMint.token, body, { operationId: null, ...options });
  const aiNavigationResult = await aiNavRequest(aiNavigation);
  capabilityResponses.set('project.ai.navigation', aiNavigationResult);
  const aiNavHash = crypto.createHash('sha256').update(JSON.stringify([
    aiNavigation.project.id, aiNavigation.project.files.map(file => [file.path, file.content ?? null]),
  ])).digest('hex');
  const aiLocation = (file, text) => ({
    file, start: { line: 0, column: text.indexOf(aiTargetName) },
    end: { line: 0, column: text.indexOf(aiTargetName) + aiTargetName.length },
  });
  const aiDefinition = aiLocation(aiTargetPath, aiTarget);
  const aiUse = aiLocation(aiCallerPath, aiCaller);
  ok('ai_navigation_resolves_exact_authored_definition_and_snapshot_scope',
    aiNavigationResult.status === 200 && aiNavigationResult.json?.schemaVersion === 'forge.ai-navigation.v1'
    && aiNavigationResult.json?.scope === 'authored-ai-snapshot' && aiNavigationResult.json?.status === 'resolved'
    && aiNavigationResult.json?.workspaceId === WORKSPACE_ID && aiNavigationResult.json?.modId === aiNavigation.project.id
    && aiNavigationResult.json?.inputHash === aiNavHash && aiNavigationResult.json?.sourceHash === aiNavHash
    && aiNavigationResult.json?.sourceHashScope === 'authored-ai-snapshot'
    && stableStringify(aiNavigationResult.json?.locations) === stableStringify([aiDefinition]), JSON.stringify(aiNavigationResult.json));
  const aiReferenceRequest = { ...aiNavigation, path: aiTargetPath, offset: aiTarget.indexOf(aiTargetName), mode: 'references' };
  const aiReferences = await aiNavRequest({ ...aiReferenceRequest, includeDeclaration: true });
  const aiUses = await aiNavRequest({ ...aiReferenceRequest, includeDeclaration: false });
  const aiDynamicCaller = aiCaller.replace('&apos;Route.NavTarget&apos;', '$script');
  const aiDynamic = await aiNavRequest({ ...aiNavigation, offset: aiDynamicCaller.indexOf('$script'),
    project: { ...aiNavigation.project, files: [
      { path: aiCallerPath, content: aiDynamicCaller }, ...aiNavigation.project.files.slice(1),
    ] },
  });
  const aiMalformedSource = await aiNavRequest({ ...aiNavigation, project: { ...aiNavigation.project,
    files: [...aiNavigation.project.files, { path: 'aiscripts/Route.Malformed.xml', content: '<aiscript name="Route.Malformed">' }],
  } });
  ok('ai_navigation_distinguishes_exact_references_dynamic_calls_and_malformed_source',
    aiReferences.status === 200 && aiReferences.json?.status === 'resolved'
    && stableStringify(aiReferences.json?.locations) === stableStringify([aiUse, aiDefinition])
    && aiUses.status === 200 && aiUses.json?.status === 'resolved'
    && stableStringify(aiUses.json?.locations) === stableStringify([aiUse])
    && aiDynamic.status === 200 && aiDynamic.json?.status === 'not-a-literal' && !aiDynamic.json?.locations
    && aiMalformedSource.status === 200 && aiMalformedSource.json?.status === 'unavailable'
    && aiMalformedSource.json?.reason === 'source' && !aiMalformedSource.json?.locations,
    JSON.stringify({ references: aiReferences.json, uses: aiUses.json, dynamic: aiDynamic.json, malformed: aiMalformedSource.json }));
  const aiNavigationLegacy = await req('POST', aiNavRoute, readKey, aiNavigation, { operationId: null });
  const aiNavigationMdGrant = await req('POST', aiNavRoute, mdNavigationMint.token, aiNavigation, { operationId: null });
  const mdNavigationAiGrant = await req('POST', mdNavRoute, aiNavigationMint.token, mdNavigation, { operationId: null });
  const aiNavigationMissingWorkspace = await aiNavRequest(aiNavigation, { workspaceId: '' });
  const aiNavigationWrongWorkspace = await aiNavRequest(aiNavigation, { workspaceId: SECOND_WORKSPACE_ID });
  const aiNavigationWrongMod = await aiNavRequest({ ...aiNavigation, project: { ...aiNavigation.project, id: 'foreign_route_mod' } });
  ok('ai_navigation_requires_its_own_grant_and_workspace',
    [aiNavigationLegacy, aiNavigationMdGrant, mdNavigationAiGrant].every(response =>
      response.status === 403 && response.json?.authorityCode === 'CAPABILITY_NOT_GRANTED' && !response.json?.locations)
    && aiNavigationMissingWorkspace.status === 400 && aiNavigationMissingWorkspace.json?.code === 'WORKSPACE_ID_REQUIRED'
    && aiNavigationWrongWorkspace.status === 403 && aiNavigationWrongWorkspace.json?.code === 'WORKSPACE_BINDING_MISMATCH'
    && !aiNavigationWrongWorkspace.json?.locations
    && aiNavigationWrongMod.status === 409 && aiNavigationWrongMod.json?.code === 'AI_NAVIGATION_WORKSPACE_MISMATCH'
    && !aiNavigationWrongMod.json?.locations);
  const aiInvalidRequest = await aiNavRequest({ ...aiNavigation, offset: -1 });
  ok('ai_navigation_rejects_malformed_requests_and_keeps_key_bytes_unchanged',
    aiInvalidRequest.status === 400 && aiInvalidRequest.json?.code === 'PROJECT_INPUT_INVALID' && !aiInvalidRequest.json?.locations
    && fs.readFileSync(agentKeysFile).equals(aiNavigationKeyBefore), JSON.stringify(aiInvalidRequest.json));
  const analysisWorkspaceAfter = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  ok('analysis_successes_preserve_workspace_receipts_and_source_trees',
    analysisWorkspaceAfter.status === 200
      && analysisWorkspaceAfter.json?.workspaceHash === analysisWorkspaceBefore.json?.workspaceHash
      && analysisWorkspaceAfter.json?.snapshotHash === analysisWorkspaceBefore.json?.snapshotHash
      && stableStringify(actionReceiptFiles()) === stableStringify(analysisReceiptFilesBefore)
      && analysisTreesBefore.every(({ root, hash }) => regularTreeHash(root) === hash));

  const keyStoreBeforeInvalidConstraint = fs.readFileSync(agentKeysFile);
  const invalidConstraints = await Promise.all([
    mkKey('write', { authorityMode: 'exact', capabilityIdentities: ['workspace.compile@99'], allowedEffects: ['read'] }),
    mkKey('write', { authorityMode: 'exact', capabilityIdentities: ['workspace.compile@1', 'workspace.compile@1'], allowedEffects: ['read'] }),
    mkKey('read', { authorityMode: 'exact', capabilityIdentities: ['project.validate@1'], allowedEffects: ['read'] }),
    mkKey('write', { authorityMode: 'exact', capabilityIdentities: 'workspace.compile@1', allowedEffects: [] }),
    mkKey('write', { authorityMode: 'exact', capabilityIdentities: ['workspace.compile@1'], allowedEffects: ['unknown-effect'] }),
  ]);
  const keyStoreAfterInvalidConstraint = fs.readFileSync(agentKeysFile);
  ok('invalid_custom_constraints_fail_before_key_store_mutation', invalidConstraints.every(result =>
    result.response.status === 400 && result.response.json?.code === 'AGENT_CAPABILITY_CONSTRAINT_INVALID' && !result.token) &&
    Buffer.compare(keyStoreBeforeInvalidConstraint, keyStoreAfterInvalidConstraint) === 0,
  JSON.stringify(invalidConstraints.map(result => ({ status: result.response.status, body: result.response.json }))));

  const invalidAuthorityRequests = await Promise.all([
    mkKey('write', { capabilityIdentities: ['workspace.compile@1'], allowedEffects: ['read'] }),
    mkKey('write', { authorityMode: 'preset', capabilityIdentities: [], allowedEffects: [] }),
    mkKey('write', { authorityMode: 'exact', capabilityIdentities: ['workspace.compile@1'] }),
    mkKey('write', { authorityMode: 'future', capabilityIdentities: [], allowedEffects: [] }),
    mkKey('write', { capabilityConstraint: { capabilityIdentities: [], allowedEffects: [] } }),
    mkKey('write', { authorityMode: 'exact', capabiltyIdentities: [], allowedEffects: [] }),
    mkKey('write', { authorityMode: 'preset', unexpectedGrant: true }),
  ]);
  const expectedInvalidAuthorityCodes = [
    'AGENT_KEY_AUTHORITY_MODE_INVALID',
    'AGENT_KEY_AUTHORITY_MODE_INVALID',
    'AGENT_KEY_AUTHORITY_MODE_INVALID',
    'AGENT_KEY_AUTHORITY_MODE_INVALID',
    'AGENT_KEY_REQUEST_INVALID',
    'AGENT_KEY_REQUEST_INVALID',
    'AGENT_KEY_REQUEST_INVALID',
  ];
  const keyStoreAfterInvalidAuthority = fs.readFileSync(agentKeysFile);
  ok('implicit_mixed_nested_and_typo_authority_requests_fail_before_key_store_mutation',
    invalidAuthorityRequests.every((result, index) => result.response.status === 400 &&
      result.response.json?.code === expectedInvalidAuthorityCodes[index] && !result.token) &&
      Buffer.compare(keyStoreBeforeInvalidConstraint, keyStoreAfterInvalidAuthority) === 0,
  JSON.stringify(invalidAuthorityRequests.map(result => ({ status: result.response.status, body: result.response.json }))));

  const customConstraint = {
    capabilityIdentities: ['project.validate@1'],
    allowedEffects: ['read', 'analyze', 'audit-write', 'audit-retention-delete'],
  };
  const customMint = await mkKey('write', { label: 'route-int-custom-write', authorityMode: 'exact', ...customConstraint });
  const customKey = customMint.token;
  ok('custom_key_is_minted_with_canonical_immutable_constraint', customMint.response.status === 200 && !!customKey &&
    customMint.response.json?.record?.authorityMode === 'exact' &&
    JSON.stringify(customMint.response.json?.record?.capabilityConstraint) === JSON.stringify(customConstraint),
  JSON.stringify(customMint.response.json?.record || {}));
  const customEffective = await req('GET', '/api/agent/capabilities/effective', customKey);
  ok('custom_effective_contract_keeps_public_and_exact_selected_capability', customEffective.status === 200 &&
    JSON.stringify(effectiveIds(customEffective)) === JSON.stringify(['project.validate', 'schema.domains.list', 'schema.element.explain']) &&
    JSON.stringify(customEffective.json?.constraint) === JSON.stringify(customConstraint) && effectiveHashIsValid(customEffective),
  JSON.stringify({ ids: effectiveIds(customEffective), exclusions: customEffective.json?.exclusions }));
  const customProject = {
    id: 'b118_custom_probe', name: 'b118_custom_probe', files: [
      { path: 'content.xml', kind: 'content', content: '<content id="b118_custom_probe" name="B118 Custom Probe" version="100"/>' },
    ],
  };
  const customValidation = await req('POST', '/api/agent/project/validate/check', customKey, { project: customProject });
  ok('custom_key_can_call_its_exact_canonical_capability', customValidation.status === 200 && typeof customValidation.json?.ok === 'boolean',
    JSON.stringify(customValidation.json?.summary || customValidation.json || {}));
  await sleep(25);
  const storeBeforeCustomDenials = fs.readFileSync(agentKeysFile);
  const workspaceBeforeCustomDenials = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const customCompileDenied = await req('POST', '/api/agent/compile', customKey, {});
  const customLegacyDenied = await req('POST', '/api/reference/complete', customKey, { path: 'md/b118.xml', content: '', line: 0, column: 0 });
  await sleep(25);
  const workspaceAfterCustomDenials = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const storeAfterCustomDenials = fs.readFileSync(agentKeysFile);
  ok('custom_key_denies_unselected_canonical_capability_before_mutation',
    customCompileDenied.status === 403 && customCompileDenied.json?.authorityCode === 'CAPABILITY_NOT_GRANTED' &&
    customCompileDenied.json?.capabilityIdentity === 'workspace.compile@2' &&
    customCompileDenied.json?.policyVersion === 'forge.route-dispositions.v4' && customCompileDenied.json?.policyHash === authorityHash &&
    workspaceAfterCustomDenials.json?.workspaceHash === workspaceBeforeCustomDenials.json?.workspaceHash &&
    workspaceAfterCustomDenials.json?.snapshotHash === workspaceBeforeCustomDenials.json?.snapshotHash,
  JSON.stringify(customCompileDenied.json || {}));
  ok('custom_key_denies_noncanonical_protected_routes', customLegacyDenied.status === 403 &&
    customLegacyDenied.json?.authorityCode === 'UNCONTRACTED_ROUTE_DENIED' &&
    customLegacyDenied.json?.policyVersion === 'forge.route-dispositions.v4' && customLegacyDenied.json?.policyHash === authorityHash,
  JSON.stringify(customLegacyDenied.json || {}));
  ok('custom_authority_denials_do_not_record_successful_key_use',
    Buffer.compare(storeBeforeCustomDenials, storeAfterCustomDenials) === 0);

  const effectMint = await mkKey('deploy', {
    label: 'route-int-effect-denied',
    authorityMode: 'exact',
    capabilityIdentities: ['workspace.generate.preview@1'],
    allowedEffects: ['read', 'analyze', 'audit-write', 'audit-retention-delete'],
  });
  const effectKey = effectMint.token;
  const effectEffective = await req('GET', '/api/agent/capabilities/effective', effectKey);
  const previewExclusion = effectEffective.json?.exclusions?.find(exclusion => exclusion.capabilityIdentity === 'workspace.generate.preview@1');
  ok('missing_effect_excludes_the_whole_selected_capability', effectEffective.status === 200 &&
    !effectiveIds(effectEffective).includes('workspace.generate.preview') &&
    previewExclusion?.code === 'CAPABILITY_EFFECT_DENIED' &&
    JSON.stringify(previewExclusion?.disallowedEffects) === JSON.stringify(['network', 'spend']),
  JSON.stringify(previewExclusion || {}));
  const usageBeforeEffectDenial = fs.existsSync(aiUsageFile) ? fs.readFileSync(aiUsageFile) : null;
  const dispatchBeforeEffectDenial = fs.existsSync(callerKeyDispatchMarker) ? fs.readFileSync(callerKeyDispatchMarker) : null;
  const effectPreviewDenied = await req('POST', '/api/agent/generate/preview', effectKey, { prompt: 'must not dispatch', apply: false });
  const usageAfterEffectDenial = fs.existsSync(aiUsageFile) ? fs.readFileSync(aiUsageFile) : null;
  const dispatchAfterEffectDenial = fs.existsSync(callerKeyDispatchMarker) ? fs.readFileSync(callerKeyDispatchMarker) : null;
  ok('missing_effect_denies_before_provider_spend_or_dispatch', effectPreviewDenied.status === 403 &&
    effectPreviewDenied.json?.authorityCode === 'CAPABILITY_EFFECT_DENIED' &&
    JSON.stringify(effectPreviewDenied.json?.disallowedEffects) === JSON.stringify(['network', 'spend']) &&
    effectPreviewDenied.json?.policyVersion === 'forge.route-dispositions.v4' && effectPreviewDenied.json?.policyHash === authorityHash &&
    String(usageAfterEffectDenial) === String(usageBeforeEffectDenial) &&
    String(dispatchAfterEffectDenial) === String(dispatchBeforeEffectDenial), JSON.stringify(effectPreviewDenied.json || {}));

  const revocableMint = await mkKey('read', { label: 'route-int-revocable' });
  const revokeResponse = await req('POST', '/api/agent/keys/revoke', SESSION_TOKEN, { id: revocableMint.response.json?.record?.id });
  const revokedDiscovery = await req('GET', '/api/agent/capabilities/effective', revocableMint.token);
  const expiredDiscovery = await req('GET', '/api/agent/capabilities/effective', EXPIRED_AGENT_KEY);
  const preRevokedDiscovery = await req('GET', '/api/agent/capabilities/effective', REVOKED_AGENT_KEY);
  const unboundDiscovery = await req('GET', '/api/agent/capabilities/effective', LEGACY_UNBOUND_KEY);
  const missingWorkspaceDiscovery = await req('GET', '/api/agent/capabilities/effective', readKey, undefined, { workspaceId: '' });
  const wrongWorkspaceDiscovery = await req('GET', '/api/agent/capabilities/effective', readKey, undefined, { workspaceId: SECOND_WORKSPACE_ID });
  ok('effective_discovery_rejects_revoked_and_expired_credentials', revokeResponse.status === 200 &&
    revokedDiscovery.status === 401 && expiredDiscovery.status === 401 && preRevokedDiscovery.status === 401,
  JSON.stringify({ revoked: revokedDiscovery.json, expired: expiredDiscovery.json, preRevoked: preRevokedDiscovery.json }));
  ok('effective_discovery_requires_exact_bound_workspace',
    unboundDiscovery.status === 403 && unboundDiscovery.json?.code === 'WORKSPACE_BINDING_REQUIRED' &&
    missingWorkspaceDiscovery.status === 400 && missingWorkspaceDiscovery.json?.code === 'WORKSPACE_ID_REQUIRED' &&
    wrongWorkspaceDiscovery.status === 403 && wrongWorkspaceDiscovery.json?.code === 'WORKSPACE_BINDING_MISMATCH',
  JSON.stringify({ unbound: unboundDiscovery.json, missing: missingWorkspaceDiscovery.json, wrong: wrongWorkspaceDiscovery.json }));

  const readBootstrap = await req('POST', '/api/agent/workspaces/bootstrap', readKey, { workspaceId: WORKSPACE_ID });
  ok('read_key_can_bootstrap_its_bound_workspace', readBootstrap.status === 200 && readBootstrap.json?.workspaceId === WORKSPACE_ID, JSON.stringify(readBootstrap.json || {}));
  const readWorkspaceList = await req('GET', '/api/agent/workspaces', readKey);
  ok('read_key_lists_only_its_bound_workspace',
    readWorkspaceList.status === 200 && readWorkspaceList.json?.workspaces?.length === 1 && readWorkspaceList.json.workspaces[0]?.workspaceId === WORKSPACE_ID,
    JSON.stringify(readWorkspaceList.json || {}));
  const readReferenceCompletion = await req('POST', '/api/reference/complete', readKey, { path: 'md/w2a.xml', content: '', line: 0, column: 0 });
  ok('read_key_can_run_reviewed_deterministic_analysis', readReferenceCompletion.status === 200 && Array.isArray(readReferenceCompletion.json), `status=${readReferenceCompletion.status}`);
  // #91 faction matrix and #88 evidence pack: pure, read-key analysis routes.
  const matrixXml = '<factions><faction id="aaa"><relations><relation faction="bbb" relation="0.5"/></relations></faction><faction id="bbb"><relations><relation faction="aaa" relation="-0.25"/></relations></faction></factions>';
  const matrixOk = await req('POST', '/api/reference/faction-matrix', readKey, { sources: [{ path: 'libraries/factions.xml', xml: matrixXml }] });
  const matrixBad = await req('POST', '/api/reference/faction-matrix', readKey, { sources: [], extra: 1 });
  ok('faction_matrix_route_returns_directional_cells_and_rejects_bad_input',
    matrixOk.status === 200 && matrixOk.json?.matrix?.cells?.length === 2 && matrixOk.json.matrix.asymmetric?.length === 1
      && matrixOk.json.matrix.coverage?.startingValuesOnly === true
      && matrixBad.status === 400 && matrixBad.json?.code === 'CAPABILITY_INPUT_INVALID',
    JSON.stringify({ status: matrixOk.status, bad: matrixBad.status }));
  const packSecret = 'x4fk_' + 'a'.repeat(32);
  const packOk = await req('POST', '/api/reference/evidence-pack', readKey, { forgeVersion: '0.0.0', reproSteps: 'opened the map; key ' + packSecret + ' at C:/Users/someone/mod' });
  const packPreview = await req('POST', '/api/reference/evidence-pack', readKey, { forgeVersion: '0.0.0', preview: true });
  const packBad = await req('POST', '/api/reference/evidence-pack', readKey, { gameLog: 5 });
  const packZip = Buffer.from(packOk.json?.zipBase64 || '', 'base64').toString('latin1');
  ok('evidence_pack_route_scrubs_secrets_previews_without_zip_and_rejects_bad_input',
    packOk.status === 200 && packOk.json?.files?.includes('manifest.json') && packZip.length > 0
      && !packZip.includes(packSecret) && !packZip.includes('someone')
      && packPreview.status === 200 && packPreview.json?.preview === true && packPreview.json.zipBase64 === undefined
      && packBad.status === 400 && packBad.json?.code === 'CAPABILITY_INPUT_INVALID',
    JSON.stringify({ ok: packOk.status, files: packOk.json?.files, zipLen: packZip.length, secret: packZip.includes(packSecret), name: packZip.includes('someone'), preview: packPreview.status, previewFlag: packPreview.json?.preview, previewZip: packPreview.json?.zipBase64 === undefined, bad: packBad.status, badCode: packBad.json?.code }));
  const readHostFileDenied = await req('POST', '/api/agent/npc-identity-probe/correlate', readKey, {
    beforeSavePath: path.join(tmp, 'must-not-read-before.xml'),
    afterSavePath: path.join(tmp, 'must-not-read-after.xml'),
  });
  ok('read_key_cannot_cross_host_file_boundary',
    readHostFileDenied.status === 403 && readHostFileDenied.json?.authorityCode === 'AGENT_SCOPE_DENIED' &&
    JSON.stringify(readHostFileDenied.json?.requiredScopes) === JSON.stringify(['deploy']),
    JSON.stringify(readHostFileDenied.json || {}));
  const readPatchRootsDenied = await req('GET', `/api/agent/patch-readiness?${new URLSearchParams({
    fromPath: 'must-not-read', oldRoot: path.join(tmp, 'must-not-read-old'), newRoot: path.join(tmp, 'must-not-read-new'),
  })}`, readKey);
  ok('read_key_cannot_select_patch_readiness_host_roots',
    readPatchRootsDenied.status === 403 && readPatchRootsDenied.json?.authorityCode === 'AGENT_SCOPE_DENIED' &&
    JSON.stringify(readPatchRootsDenied.json?.requiredScopes) === JSON.stringify(['deploy']),
    JSON.stringify(readPatchRootsDenied.json || {}));

  const writeCompile = await req('POST', '/api/agent/compile', writeKey, {});
  ok('write_key_can_compile_bound_workspace', writeCompile.status === 200 && writeCompile.json?.success === true && writeCompile.json?.workspaceId === WORKSPACE_ID, JSON.stringify(writeCompile.json || {}));
  const beforeWriteDryRun = await req('GET', '/api/agent/workspace', writeKey);
  const writeMergeDryRun = await req('POST', '/api/agent/workspace/merge', writeKey, {
    changes: { description: 'W2A write-scope dry run' },
    expectedHead: beforeWriteDryRun.json?.workspaceHash,
    expectedSnapshotHash: beforeWriteDryRun.json?.snapshotHash,
    dryRun: true,
  });
  const afterWriteDryRun = await req('GET', '/api/agent/workspace', writeKey);
  ok('write_key_can_reach_guarded_dry_run_without_mutation',
    writeMergeDryRun.status === 200 && writeMergeDryRun.json?.dryRun === true && writeMergeDryRun.json?.applied === false &&
    afterWriteDryRun.json?.workspaceHash === beforeWriteDryRun.json?.workspaceHash &&
    afterWriteDryRun.json?.snapshotHash === beforeWriteDryRun.json?.snapshotHash &&
    afterWriteDryRun.json?.version === beforeWriteDryRun.json?.version,
    JSON.stringify(writeMergeDryRun.json || {}));

  const writePreviewDenied = await req('POST', '/api/agent/generate/preview', writeKey, { prompt: 42 });
  ok('write_key_cannot_cross_provider_boundary',
    writePreviewDenied.status === 403 && writePreviewDenied.json?.authorityCode === 'AGENT_SCOPE_DENIED' &&
    JSON.stringify(writePreviewDenied.json?.requiredScopes) === JSON.stringify(['deploy']) &&
    writePreviewDenied.json?.policyVersion === 'forge.route-dispositions.v4' && writePreviewDenied.json?.policyHash === authorityHash,
    JSON.stringify(writePreviewDenied.json || {}));
  const deployPreviewInputRejected = await req('POST', '/api/agent/generate/preview', deployKey, { prompt: 42 });
  ok('deploy_key_reaches_preview_adapter_before_provider_work',
    deployPreviewInputRejected.status === 400 && deployPreviewInputRejected.json?.code === 'CAPABILITY_INPUT_INVALID' && !deployPreviewInputRejected.json?.authorityCode,
    JSON.stringify(deployPreviewInputRejected.json || {}));

  const readWriteDenied = await req('POST', '/api/agent/workspace', readKey, { workspace: {} });
  ok('read_key_exact_write_denial_has_policy_evidence',
    readWriteDenied.status === 403 && readWriteDenied.json?.authorityCode === 'AGENT_SCOPE_DENIED' &&
    JSON.stringify(readWriteDenied.json?.requiredScopes) === JSON.stringify(['write', 'deploy']) &&
    readWriteDenied.json?.policyVersion === 'forge.route-dispositions.v4' && readWriteDenied.json?.policyHash === authorityHash,
    JSON.stringify(readWriteDenied.json || {}));
  const writeDeployDenied = await req('POST', '/api/agent/deploy', writeKey, { workspace: routeTestWorkspace });
  ok('write_key_exact_deploy_denial_has_policy_evidence',
    writeDeployDenied.status === 403 && writeDeployDenied.json?.authorityCode === 'AGENT_SCOPE_DENIED' &&
    JSON.stringify(writeDeployDenied.json?.requiredScopes) === JSON.stringify(['deploy']) && writeDeployDenied.json?.policyHash === authorityHash,
    JSON.stringify(writeDeployDenied.json || {}));

  const aiKeysPath = path.join(dataDir, 'ai-keys.json');
  const configPath = path.join(configDir, 'config.json');
  // End the read-only log fixture before testing initially-unconfigured directory writes.
  fs.unlinkSync(configPath);
  const harvestedSchemasPath = path.join(dataDir, 'harvested-schemas');
  ok('studio_only_mutation_fixtures_start_clean', !fs.existsSync(aiKeysPath) && !fs.existsSync(configPath) && !fs.existsSync(harvestedSchemasPath));
  const deployAiStatusDenied = await req('GET', '/api/ai/keys/status', deployKey);
  const deployAiWriteDenied = await req('POST', '/api/ai/keys', deployKey, { provider: 'gemini', key: 'must-not-persist' });
  const deployConfigDenied = await req('POST', '/api/schema/config', deployKey, { x4GamePath: gameRoot, x4ReferenceRoot: referenceRoot, modWorkspacePath: safeWorkspace });
  const deployHarvestDenied = await req('POST', '/api/agent/setup/harvest-schemas', deployKey, { gameRoot });
  for (const [name, response] of [
    ['deploy_key_cannot_read_provider_key_status', deployAiStatusDenied],
    ['deploy_key_cannot_write_provider_keys', deployAiWriteDenied],
    ['deploy_key_cannot_write_standing_config', deployConfigDenied],
    ['deploy_key_cannot_harvest_standing_schemas', deployHarvestDenied],
  ]) {
    ok(name, response.status === 403 && response.json?.authorityCode === 'STUDIO_SESSION_REQUIRED' &&
      Array.isArray(response.json?.requiredScopes) && response.json.requiredScopes.length === 0 && response.json?.policyHash === authorityHash,
    JSON.stringify(response.json || {}));
  }
  ok('studio_only_denials_leave_credentials_config_and_harvest_unchanged',
    !fs.existsSync(aiKeysPath) && !fs.existsSync(configPath) && !fs.existsSync(harvestedSchemasPath));

  const studioWorkspacesBeforeDeniedCreate = await req('GET', '/api/agent/workspaces', SESSION_TOKEN);
  const deployCreateDenied = await req('POST', '/api/agent/workspaces', deployKey, {
    clientId: `client_denied_${process.pid}`,
    workspace: { ...routeTestWorkspace, name: 'Denied third workspace' },
  });
  const writeCreateDenied = await req('POST', '/api/agent/workspaces', writeKey, {
    path: 'denied_write_scope_mod',
  });
  const studioWorkspacesAfterDeniedCreate = await req('GET', '/api/agent/workspaces', SESSION_TOKEN);
  ok('deploy_key_cannot_administer_workspace_registry',
    deployCreateDenied.status === 403 && deployCreateDenied.json?.code === 'UNBOUND_AGENT_KEY_REQUIRED' &&
    studioWorkspacesAfterDeniedCreate.json?.workspaces?.length === studioWorkspacesBeforeDeniedCreate.json?.workspaces?.length,
    JSON.stringify(deployCreateDenied.json || {}));
  ok('write_key_cannot_provision_workspace_via_agent_route',
    writeCreateDenied.status === 403 && writeCreateDenied.json?.authorityCode === 'AGENT_SCOPE_DENIED' &&
    studioWorkspacesAfterDeniedCreate.json?.workspaces?.length === studioWorkspacesBeforeDeniedCreate.json?.workspaces?.length,
    JSON.stringify(writeCreateDenied.json || {}));

  const usageBeforeLegacyDenied = fs.existsSync(aiUsageFile) ? fs.readFileSync(aiUsageFile) : null;
  const deployLegacyGenerateDenied = await req('POST', '/api/agent/generate', deployKey, { prompt: 'must not dispatch', apply: false });
  const usageAfterLegacyDenied = fs.existsSync(aiUsageFile) ? fs.readFileSync(aiUsageFile) : null;
  ok('deploy_key_cannot_use_legacy_applying_generation',
    deployLegacyGenerateDenied.status === 403 && deployLegacyGenerateDenied.json?.authorityCode === 'STUDIO_SESSION_REQUIRED' &&
    String(usageAfterLegacyDenied) === String(usageBeforeLegacyDenied), JSON.stringify(deployLegacyGenerateDenied.json || {}));

  const usageBeforeForgedOrigin = fs.existsSync(aiUsageFile) ? fs.readFileSync(aiUsageFile) : null;
  const forgedOriginProvider = await req('POST', '/api/gemini', deployKey, { prompt: 'must reject before provider dispatch' }, {
    headers: { Origin: `http://127.0.0.1:${PORT}`, Referer: `http://127.0.0.1:${PORT}/` },
  });
  const usageAfterForgedOrigin = fs.existsSync(aiUsageFile) ? fs.readFileSync(aiUsageFile) : null;
  ok('agent_origin_spoof_cannot_use_studio_provider_credentials',
    forgedOriginProvider.status === 500 && /external\/agent requests must supply their own key/i.test(forgedOriginProvider.json?.error || '') &&
    String(usageAfterForgedOrigin) === String(usageBeforeForgedOrigin) && !fs.existsSync(callerKeyDispatchMarker), JSON.stringify(forgedOriginProvider.json || {}));

  const callerKeyUsageBefore = await req('GET', '/api/ai/usage', SESSION_TOKEN);
  const callerKeyProvider = await req('POST', '/api/gemini', deployKey, { prompt: '__FORGE_ROUTE_TEST_CALLER_KEY__' }, {
    headers: { 'x-custom-api-key': CALLER_PROVIDER_KEY },
  });
  const callerKeyUsageAfter = await req('GET', '/api/ai/usage', SESSION_TOKEN);
  const callerKeyMarkerText = fs.existsSync(callerKeyDispatchMarker)
    ? fs.readFileSync(callerKeyDispatchMarker, 'utf8')
    : '';
  const callerKeyDispatches = callerKeyMarkerText
    ? callerKeyMarkerText.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
    : [];
  ok('deploy_key_with_caller_provider_key_reaches_metered_dispatch_boundary',
    callerKeyProvider.status === 200 && /caller-supplied provider key accepted/i.test(callerKeyProvider.json?.text || '') &&
    callerKeyUsageAfter.json?.totalToday === callerKeyUsageBefore.json?.totalToday + 1 &&
    callerKeyDispatches.length === 1 && callerKeyDispatches[0]?.credentialSource === 'caller',
    JSON.stringify({ response: callerKeyProvider.json, before: callerKeyUsageBefore.json, after: callerKeyUsageAfter.json, dispatches: callerKeyDispatches }));
  ok('caller_provider_key_is_not_logged_or_written_to_evidence',
    !callerKeyMarkerText.includes(CALLER_PROVIDER_KEY) && !child.output.includes(CALLER_PROVIDER_KEY),
    JSON.stringify({ markerContainsKey: callerKeyMarkerText.includes(CALLER_PROVIDER_KEY), serverOutputContainsKey: child.output.includes(CALLER_PROVIDER_KEY) }));

  const unknownAgentRoute = await req('GET', '/api/agent/unreviewed-future-route', deployKey);
  ok('unknown_route_never_inherits_deploy_authority',
    unknownAgentRoute.status === 403 && unknownAgentRoute.json?.authorityCode === 'AUTHORITY_ROUTE_UNREVIEWED' && unknownAgentRoute.json?.policyHash === authorityHash,
    JSON.stringify(unknownAgentRoute.json || {}));
  const encodedSeparatorRoute = await req('GET', '/api/agent/history/a%2Fb/raw', deployKey);
  ok('encoded_separator_route_is_rejected_as_malformed_authority',
    encodedSeparatorRoute.status === 403 && encodedSeparatorRoute.json?.authorityCode === 'AUTHORITY_PATH_MALFORMED' && encodedSeparatorRoute.json?.policyHash === authorityHash,
    JSON.stringify(encodedSeparatorRoute.json || {}));
  const caseVariantRoute = await req('GET', '/api/agent/Workspace', deployKey);
  ok('case_variant_route_is_not_authorized_or_dispatched',
    caseVariantRoute.status === 403 && caseVariantRoute.json?.authorityCode === 'AUTHORITY_ROUTE_UNREVIEWED',
    JSON.stringify(caseVariantRoute.json || {}));
  const slashVariantRoute = await req('GET', '/api/agent/workspace/', deployKey);
  ok('trailing_slash_variant_is_rejected_as_malformed_authority',
    slashVariantRoute.status === 403 && slashVariantRoute.json?.authorityCode === 'AUTHORITY_PATH_MALFORMED',
    JSON.stringify(slashVariantRoute.json || {}));

  const beforeForceDenied = await req('GET', '/api/agent/workspace', writeKey);
  // The successful read's response-finish audit write can land just after the client has
  // consumed the body. Let that authorized use settle before taking the denial baseline.
  await sleep(25);
  const keyStoreBeforeForceDenied = fs.readFileSync(agentKeysFile);
  const forceDenied = await req('POST', '/api/agent/workspace', writeKey, {
    workspace: { ...beforeForceDenied.json?.workspace, description: 'must not force' },
    force: true,
  });
  await sleep(25);
  const keyStoreAfterForceDenied = fs.readFileSync(agentKeysFile);
  ok('handler_level_denial_does_not_record_successful_key_use',
    Buffer.compare(keyStoreAfterForceDenied, keyStoreBeforeForceDenied) === 0,
    `before=${crypto.createHash('sha256').update(keyStoreBeforeForceDenied).digest('hex')} after=${crypto.createHash('sha256').update(keyStoreAfterForceDenied).digest('hex')}`);
  const afterForceDenied = await req('GET', '/api/agent/workspace', writeKey);
  ok('write_key_force_is_denied_without_workspace_mutation',
    forceDenied.status === 403 && forceDenied.json?.authorityCode === 'AGENT_SCOPE_DENIED' &&
    JSON.stringify(forceDenied.json?.requiredScopes) === JSON.stringify(['deploy']) &&
    afterForceDenied.json?.workspaceHash === beforeForceDenied.json?.workspaceHash &&
    afterForceDenied.json?.snapshotHash === beforeForceDenied.json?.snapshotHash &&
    afterForceDenied.json?.version === beforeForceDenied.json?.version,
    JSON.stringify(forceDenied.json || {}));

  ok('workspace_bound_key_cannot_forge_other_identity', (await req('GET', '/api/agent/workspace', readKey, undefined, { workspaceId: SECOND_WORKSPACE_ID })).json?.code === 'WORKSPACE_BINDING_MISMATCH');
  const parkedReadDenied = await req('GET', '/api/agent/workspace/parked', readKey);
  ok('workspace_bound_read_key_cannot_enumerate_parked_workspaces', parkedReadDenied.status === 403 && parkedReadDenied.json?.code === 'insufficient_scope', JSON.stringify(parkedReadDenied.json || {}));
  const parkedRestoreDenied = await req('POST', '/api/agent/workspace/restore-parked', deployKey, { targetWorkspaceId: SECOND_WORKSPACE_ID });
  ok('workspace_bound_deploy_key_cannot_restore_other_workspace', parkedRestoreDenied.status === 403 && parkedRestoreDenied.json?.code === 'insufficient_scope', JSON.stringify(parkedRestoreDenied.json || {}));
  const studioParked = await req('GET', '/api/agent/workspace/parked', SESSION_TOKEN);
  ok('studio_session_can_list_parked_workspaces', studioParked.status === 200 && studioParked.json?.parked?.some(row => row.workspaceId === SECOND_WORKSPACE_ID), JSON.stringify(studioParked.json || {}));
  const studioRestoreParked = await req('POST', '/api/agent/workspace/restore-parked', SESSION_TOKEN, { targetWorkspaceId: SECOND_WORKSPACE_ID });
  ok('studio_session_can_read_explicit_parked_workspace', studioRestoreParked.status === 200 && studioRestoreParked.json?.workspaceId === SECOND_WORKSPACE_ID && studioRestoreParked.json?.workspace?.description === 'second tab isolated', JSON.stringify(studioRestoreParked.json || {}));
  const secondHistoryIsolation = await req('GET', '/api/agent/history', SESSION_TOKEN, undefined, { workspaceId: SECOND_WORKSPACE_ID, clientId: SECOND_CLIENT_ID });
  ok('history_is_scoped_to_workspace_identity', secondHistoryIsolation.status === 200 && (secondHistoryIsolation.json?.rows || []).every(row => row.workspaceId === SECOND_WORKSPACE_ID));

  // FB-17: GitHub credentials are server-owned and session-token-only.
  const credentialInitial = await req('GET', '/api/github/credential', SESSION_TOKEN);
  ok('github_credential_starts_unconfigured', credentialInitial.status === 200 && credentialInitial.json?.configured === false);
  const githubLoadWithoutCredential = await req('POST', '/api/github/load', SESSION_TOKEN, { owner: 'x', repo: 'y', path: 'z' });
  ok('github_load_without_credential_fails_before_network', githubLoadWithoutCredential.status === 401 && githubLoadWithoutCredential.json?.code === 'GITHUB_NOT_CONNECTED');
  ok('agent_key_cannot_read_github_credential_status', (await req('GET', '/api/github/credential', readKey)).status === 403);
  ok('deploy_key_cannot_spend_github_authority', (await req('POST', '/api/github/push', deployKey, { owner: 'x', repo: 'y', files: [{ path: 'x', content: 'y' }] })).status === 403);
  const fakeGithubToken = 'ghp_route_integration_secret';
  const credentialSet = await req('POST', '/api/github/credential', SESSION_TOKEN, { token: fakeGithubToken });
  ok('studio_session_can_store_github_credential', credentialSet.status === 200 && credentialSet.json?.configured === true);
  ok('github_credential_response_never_returns_secret', !String(credentialSet.raw || '').includes(fakeGithubToken));
  const oversizedGithubPush = await req('POST', '/api/github/push', SESSION_TOKEN, {
    owner: 'bounded', repo: 'request', files: Array.from({ length: 101 }, (_, i) => ({ path: `f${i}.txt`, content: 'x' })),
  });
  ok('oversized_github_push_rejected_before_network', oversizedGithubPush.status === 413 && oversizedGithubPush.json?.code === 'GITHUB_PUSH_TOO_LARGE');
  const credentialDelete = await req('DELETE', '/api/github/credential', SESSION_TOKEN);
  ok('github_disconnect_deletes_server_credential', credentialDelete.status === 200 && credentialDelete.json?.configured === false && !fs.existsSync(path.join(dataDir, 'github-credential.json')));

  // --- read-scope contract ---
  ok('read_key_200_read_get', (await req('GET', '/api/agent/workspace', readKey)).status === 200);
  ok('read_key_403_run_command', (await req('GET', '/api/run_command?cmd=echo+hi', readKey)).status === 403); // B64-SEC1 permanent guard
  ok('read_key_403_run_command_job', (await req('POST', '/api/run_command/job', readKey, { cmd: 'echo hi' })).status === 403);
  ok('read_key_403_write_post', readWriteDenied.status === 403);
  ok('read_key_403_key_mgmt', (await req('POST', '/api/agent/keys', readKey, { label: 'x', scope: 'read', ttl: '1h' })).status === 403);

  // --- write-scope contract ---
  ok('write_key_403_run_command', (await req('GET', '/api/run_command?cmd=echo+hi', writeKey)).status === 403);
  ok('write_key_403_key_mgmt', (await req('GET', '/api/agent/keys', writeKey)).status === 403);

  // --- directory-role safety: save-time rejection + old-config runtime guard ---
  const unsafeConfig = await req('POST', '/api/schema/config', SESSION_TOKEN, {
    x4GamePath: gameRoot,
    x4ReferenceRoot: referenceRoot,
    modWorkspacePath: liveExtensions,
    filesystemPath: liveExtensions,
  });
  ok('unsafe_live_workspace_config_rejected', unsafeConfig.status === 400 && unsafeConfig.json?.code === 'PROTECTED_ROOT_OVERLAP', `status=${unsafeConfig.status} code=${unsafeConfig.json?.code}`);
  ok('rejected_config_not_persisted', !fs.existsSync(path.join(configDir, 'config.json')));

  const deployedRolesConfig = {
    x4GamePath: gameRoot,
    x4ReferenceRoot: referenceRoot,
    modWorkspacePath: safeWorkspace,
    filesystemPath: liveExtensions,
  };
  const safeConfig = await req('POST', '/api/schema/config', SESSION_TOKEN, deployedRolesConfig);
  ok('isolated_workspace_and_deployed_filesystem_saved', safeConfig.status === 200 && safeConfig.json?.directorySafety?.safe === true, `status=${safeConfig.status}`);
  const extensionDoctorCapabilityResponse = await req('GET', '/api/agent/extension-doctor', SESSION_TOKEN);
  capabilityResponses.set('extensions.conflicts.analyze', extensionDoctorCapabilityResponse);

  // B119: UI source text has a bounded per-file allowance above the generic passthrough cap,
  // while unrelated text and UI source above that allowance remain omitted and disk-backed.
  const b119UiPolicyName = 'b119_ui_inline_policy_fixture';
  const b119UiPolicyRoot = path.join(safeWorkspace, b119UiPolicyName);
  const b119InlineLua = `${'-- B119 inline UI source fixture\n'.repeat(14_000)}return {}\n`;
  const b119ComparableText = 'B119 unrelated text fixture\n'.repeat(Math.ceil(b119InlineLua.length / 28));
  const b119OversizedLua = `${'-- B119 oversized UI source fixture\n'.repeat(140_000)}return {}\n`;
  const b119OversizedRegistration = '<file name="ui/b119_oversized.lua"/>';
  const b119UiXml = `<?xml version="1.0"?><addon><environment type="menus"><file name="ui/b119_inline.lua"/>${b119OversizedRegistration}</environment></addon>`;
  fs.mkdirSync(path.join(b119UiPolicyRoot, 'ui'), { recursive: true });
  fs.mkdirSync(path.join(b119UiPolicyRoot, 'unrelated'), { recursive: true });
  fs.writeFileSync(path.join(b119UiPolicyRoot, 'content.xml'), '<content id="b119_ui_inline_policy_fixture" name="B119 UI Inline Policy Fixture" version="100"/>');
  fs.writeFileSync(path.join(b119UiPolicyRoot, 'ui.xml'), b119UiXml);
  fs.writeFileSync(path.join(b119UiPolicyRoot, 'ui', 'b119_inline.lua'), b119InlineLua);
  fs.writeFileSync(path.join(b119UiPolicyRoot, 'ui', 'b119_oversized.lua'), b119OversizedLua);
  fs.writeFileSync(path.join(b119UiPolicyRoot, 'unrelated', 'b119_comparable.txt'), b119ComparableText);
  fs.writeFileSync(path.join(b119UiPolicyRoot, 'unrelated', 'b119_binary.bin'), Buffer.alloc(Buffer.byteLength(b119InlineLua, 'utf8'), 0x42));
  const b119UiPolicyImport = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: b119UiPolicyName });
  const b119UiWorkspace = b119UiPolicyImport.json?.workspace;
  const b119InlineEntry = b119UiWorkspace?.uiSourceFiles?.find(entry => entry.path === 'ui/b119_inline.lua');
  const b119InlineClassification = b119UiPolicyImport.json?.report?.classification?.find(entry => entry.path === 'ui/b119_inline.lua');
  ok('b119_ui_lua_above_legacy_cap_imports_byte_exactly',
    b119UiPolicyImport.status === 200
      && b119InlineEntry?.kind === 'lua'
      && b119InlineEntry?.omitted !== true
      && typeof b119InlineEntry?.content === 'string'
      && Buffer.from(b119InlineEntry.content, 'utf8').equals(fs.readFileSync(path.join(b119UiPolicyRoot, 'ui', 'b119_inline.lua')))
      && b119InlineClassification?.class === 'editable'
      && !b119UiWorkspace?.passthroughFiles?.some(entry => entry.path === 'ui/b119_inline.lua'),
    `status=${b119UiPolicyImport.status} bytes=${Buffer.byteLength(String(b119InlineEntry?.content || ''), 'utf8')}`);
  const b119ComparableEntry = b119UiWorkspace?.passthroughFiles?.find(entry => entry.path === 'unrelated/b119_comparable.txt');
  const b119ComparableClassification = b119UiPolicyImport.json?.report?.classification?.find(entry => entry.path === 'unrelated/b119_comparable.txt');
  ok('b119_unrelated_text_keeps_generic_inline_cap',
    b119ComparableEntry?.reason === 'too_large'
      && b119ComparableEntry?.omitted === true
      && b119ComparableEntry?.bytes === fs.statSync(path.join(b119UiPolicyRoot, 'unrelated', 'b119_comparable.txt')).size
      && b119ComparableClassification?.class === 'passthrough',
    `reason=${b119ComparableEntry?.reason} omitted=${b119ComparableEntry?.omitted}`);
  const b119BinaryEntry = b119UiWorkspace?.passthroughFiles?.find(entry => entry.path === 'unrelated/b119_binary.bin');
  const b119BinaryClassification = b119UiPolicyImport.json?.report?.classification?.find(entry => entry.path === 'unrelated/b119_binary.bin');
  ok('b119_binary_keeps_generic_inline_cap',
    b119BinaryEntry?.reason === 'binary'
      && b119BinaryEntry?.omitted === true
      && b119BinaryEntry?.bytes === fs.statSync(path.join(b119UiPolicyRoot, 'unrelated', 'b119_binary.bin')).size
      && b119BinaryClassification?.class === 'binary',
    `reason=${b119BinaryEntry?.reason} omitted=${b119BinaryEntry?.omitted}`);
  const b119UiXmlEntry = b119UiWorkspace?.uiSourceFiles?.find(entry => entry.path === 'ui.xml');
  const b119OversizedEntry = b119UiWorkspace?.uiSourceFiles?.find(entry => entry.path === 'ui/b119_oversized.lua');
  ok('b119_ui_lua_above_bounded_allowance_stays_omitted',
    b119UiXmlEntry?.kind === 'ui'
      && b119UiXmlEntry.content === b119UiXml
      && b119UiXmlEntry.content.includes(b119OversizedRegistration)
      && b119OversizedEntry?.kind === 'lua'
      && b119OversizedEntry?.omitted === true
      && !Object.hasOwn(b119OversizedEntry, 'content')
      && b119OversizedEntry.bytes > 4 * 1024 * 1024
      && b119OversizedEntry.bytes === fs.statSync(path.join(b119UiPolicyRoot, 'ui', 'b119_oversized.lua')).size
      && !b119UiWorkspace?.passthroughFiles?.some(entry => ['ui.xml', 'ui/b119_oversized.lua'].includes(entry.path)),
    `registered=${b119UiXmlEntry?.content?.includes(b119OversizedRegistration) === true} kind=${b119OversizedEntry?.kind} omitted=${b119OversizedEntry?.omitted}`);

  const b119BudgetName = 'b119_ui_total_budget_fixture';
  const b119BudgetRoot = path.join(safeWorkspace, b119BudgetName);
  const b119BudgetLua = `${'-- B119 total inline budget fixture\n'.repeat(100_000)}return {}\n`;
  fs.mkdirSync(path.join(b119BudgetRoot, 'ui'), { recursive: true });
  fs.writeFileSync(path.join(b119BudgetRoot, 'content.xml'), '<content id="b119_ui_total_budget_fixture" name="B119 UI Total Budget Fixture" version="100"/>');
  fs.writeFileSync(path.join(b119BudgetRoot, 'ui.xml'), '<?xml version="1.0"?><addon><environment type="menus"><file name="ui/b119_budget_a.lua"/><file name="ui/b119_budget_b.lua"/></environment></addon>');
  fs.writeFileSync(path.join(b119BudgetRoot, 'ui', 'b119_budget_a.lua'), b119BudgetLua);
  fs.writeFileSync(path.join(b119BudgetRoot, 'ui', 'b119_budget_b.lua'), b119BudgetLua);
  const b119BudgetImport = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: b119BudgetName });
  const b119BudgetEntries = b119BudgetImport.json?.workspace?.uiSourceFiles?.filter(entry => /^ui\/b119_budget_[ab]\.lua$/.test(entry.path)) || [];
  const b119BudgetInlineEntries = b119BudgetEntries.filter(entry => entry.omitted !== true);
  const b119BudgetOmittedEntries = b119BudgetEntries.filter(entry => entry.omitted === true);
  const b119BudgetWorkspace = b119BudgetImport.json?.workspace;
  const b119TotalInlineBytes = [...(b119BudgetWorkspace?.uiSourceFiles || []), ...(b119BudgetWorkspace?.passthroughFiles || [])]
    .reduce((total, entry) => total + (typeof entry.content === 'string' ? Buffer.byteLength(entry.content, 'utf8') : 0), 0);
  ok('b119_ui_total_inline_budget_remains_bounded',
    b119BudgetImport.status === 200
      && b119BudgetEntries.length === 2
      && b119BudgetEntries.every(entry => entry.kind === 'lua')
      && b119BudgetInlineEntries.length === 1 && b119BudgetOmittedEntries.length === 1
      && b119BudgetInlineEntries[0].content === b119BudgetLua
      && !Object.hasOwn(b119BudgetOmittedEntries[0], 'content')
      && b119BudgetOmittedEntries[0].bytes === Buffer.byteLength(b119BudgetLua, 'utf8')
      && b119BudgetOmittedEntries[0].bytes < 4 * 1024 * 1024
      && b119TotalInlineBytes <= 6 * 1024 * 1024
      && !b119BudgetWorkspace?.passthroughFiles?.some(entry => /^ui\/b119_budget_[ab]\.lua$/.test(entry.path)),
    JSON.stringify({ entries: b119BudgetEntries.map(entry => ({ path: entry.path, kind: entry.kind, omitted: entry.omitted, bytes: entry.bytes })), totalInlineBytes: b119TotalInlineBytes }));

  const patchModRoot = path.join(safeWorkspace, 'patch_capability');
  const patchOldRoot = path.join(tmp, 'patch-old');
  const patchNewRoot = path.join(tmp, 'patch-new');
  fs.mkdirSync(path.join(patchModRoot, 'libraries'), { recursive: true });
  fs.mkdirSync(path.join(patchOldRoot, 'libraries'), { recursive: true });
  fs.mkdirSync(path.join(patchNewRoot, 'libraries'), { recursive: true });
  fs.writeFileSync(path.join(patchModRoot, 'content.xml'), '<content id="patch_capability" name="Patch Capability" version="100"/>');
  fs.writeFileSync(path.join(patchModRoot, 'libraries', 'wares.xml'), '<diff><replace sel="/wares/ware[@id=\'routeware\']"><ware id="routeware"/></replace></diff>');
  const patchBaseXml = '<wares><ware id="routeware" name="Route Ware"/></wares>';
  fs.writeFileSync(path.join(patchOldRoot, 'libraries', 'wares.xml'), patchBaseXml);
  fs.writeFileSync(path.join(patchNewRoot, 'libraries', 'wares.xml'), patchBaseXml);
  const patchQuery = new URLSearchParams({ fromPath: 'patch_capability', oldRoot: patchOldRoot, newRoot: patchNewRoot });
  const patchReadinessCapabilityResponse = await req('GET', `/api/agent/patch-readiness?${patchQuery}`, deployKey);
  ok('deploy_key_can_run_reviewed_patch_readiness_host_reads',
    patchReadinessCapabilityResponse.status === 200 && patchReadinessCapabilityResponse.json?.diffFiles === 1,
    JSON.stringify(patchReadinessCapabilityResponse.json || {}));
  capabilityResponses.set('patch.readiness.analyze', patchReadinessCapabilityResponse);

  // W3B1 replace slice: prove the external response projection against canonical persisted bytes.
  const replaceProofOperationId = 'forge_op_w3b1_replace_proof';
  const replaceRawWorkspaceMarker = 'W3B1_REPLACE_RAW_WORKSPACE_PAYLOAD';
  const replaceProofBefore = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const replaceProofWorkspace = {
    ...replaceProofBefore.json?.workspace,
    description: replaceRawWorkspaceMarker,
  };
  const replaceProofBody = {
    workspace: replaceProofWorkspace,
    expectedHead: replaceProofBefore.json?.workspaceHash,
    expectedSnapshotHash: replaceProofBefore.json?.snapshotHash,
  };

  const receiptFilesBeforeMissingId = actionReceiptFiles();
  const missingReplaceOperation = await req(
    'POST',
    '/api/agent/workspace',
    SESSION_TOKEN,
    replaceProofBody,
    { operationId: null },
  );
  const afterMissingReplaceOperation = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  ok('workspace_replace_missing_operation_id_refused_before_receipt',
    missingReplaceOperation.status === 400
      && missingReplaceOperation.json?.code === 'ACTION_RECEIPT_OPERATION_ID_INVALID'
      && workspaceStateFingerprint(afterMissingReplaceOperation) === workspaceStateFingerprint(replaceProofBefore)
      && stableStringify(actionReceiptFiles()) === stableStringify(receiptFilesBeforeMissingId),
    `status=${missingReplaceOperation.status} code=${missingReplaceOperation.json?.code}`);

  const receiptFilesBeforeMalformedId = actionReceiptFiles();
  const malformedReplaceOperation = await req(
    'POST',
    '/api/agent/workspace',
    SESSION_TOKEN,
    replaceProofBody,
    { operationId: 'forge/op/malformed' },
  );
  const afterMalformedReplaceOperation = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  ok('workspace_replace_malformed_operation_id_refused_before_receipt',
    malformedReplaceOperation.status === 400
      && malformedReplaceOperation.json?.code === 'ACTION_RECEIPT_OPERATION_ID_INVALID'
      && workspaceStateFingerprint(afterMalformedReplaceOperation) === workspaceStateFingerprint(replaceProofBefore)
      && stableStringify(actionReceiptFiles()) === stableStringify(receiptFilesBeforeMalformedId),
    `status=${malformedReplaceOperation.status} code=${malformedReplaceOperation.json?.code}`);

  const receiptFilesBeforeReplace = actionReceiptFiles();
  const replaceProof = await req(
    'POST',
    '/api/agent/workspace',
    SESSION_TOKEN,
    replaceProofBody,
    { operationId: replaceProofOperationId },
  );
  const replaceProofAfter = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const replaceProjection = replaceProof.json?.receipt;
  const replaceReceiptEvidence = reopenPersistedActionReceipt(replaceProjection);
  const replaceReceipt = replaceReceiptEvidence.ok ? replaceReceiptEvidence.record : undefined;
  ok('workspace_replace_returns_committed_receipt_projection',
    replaceProof.status === 200
      && replaceProof.json?.success === true
      && replaceProof.json?.applied === true
      && replaceProjection?.status === 'committed'
      && Object.keys(replaceProjection || {}).sort().join(',') === 'hash,id,status'
      && actionReceiptFiles().length === receiptFilesBeforeReplace.length + 1
      && replaceProof.json?.version === replaceProofAfter.json?.version
      && replaceProof.json?.workspaceHash === replaceProofAfter.json?.workspaceHash
      && replaceProof.json?.snapshotHash === replaceProofAfter.json?.snapshotHash,
    `status=${replaceProof.status} receipt=${replaceProjection?.status}`);
  ok('workspace_replace_persisted_receipt_is_canonical_and_hash_verified',
    replaceReceiptEvidence.ok
      && replaceReceiptEvidence.canonical === true
      && replaceReceiptEvidence.computedHash === replaceReceipt?.hash
      && replaceReceiptEvidence.projectionMatches === true,
    `reopened=${replaceReceiptEvidence.ok} canonical=${replaceReceiptEvidence.canonical === true}`);
  ok('workspace_replace_persisted_receipt_has_exact_identity',
    replaceReceipt?.schema === 'forge.action-receipt.v1'
      && replaceReceipt?.status === 'committed'
      && replaceReceipt?.capability?.legacyRoute === '/api/agent/workspace'
      && replaceReceipt?.capability?.method === 'POST'
      && replaceReceipt?.metadata?.route === 'POST /api/agent/workspace'
      && replaceReceipt?.authority?.scope === 'workspace'
      && replaceReceipt?.authority?.operationId === replaceProofOperationId
      && replaceReceipt?.authority?.workspaceId === WORKSPACE_ID
      && replaceReceipt?.actor?.kind === 'human'
      && replaceReceipt?.actor?.id === 'studio'
      && replaceReceipt?.client?.channel === 'studio'
      && replaceReceipt?.client?.id === CLIENT_ID
      && replaceReceipt?.client?.version === '2026-07-30.agent.v4',
    `route=${replaceReceipt?.metadata?.route} status=${replaceReceipt?.status}`);

  const replaceBeforeHashes = workspaceReceiptHashes(replaceProofBefore.json?.workspace);
  const replaceAfterHashes = workspaceReceiptHashes(replaceProofAfter.json?.workspace);
  const replaceBeforeResources = new Map((replaceReceipt?.authority?.resources || []).map(resource => [resource.role, resource]));
  const replaceAfterResources = new Map((replaceReceipt?.after?.resources || []).map(resource => [resource.role, resource]));
  ok('workspace_replace_persisted_receipt_has_truthful_paired_resources',
    replaceReceipt?.after?.outcome === 'applied'
      && replaceBeforeResources.size === 2
      && replaceAfterResources.size === 2
      && replaceBeforeResources.get('workspace')?.root === 'workspace'
      && replaceBeforeResources.get('workspace')?.relativePath === `${WORKSPACE_ID}/content`
      && replaceBeforeResources.get('workspace')?.beforeHash === replaceBeforeHashes.workspace
      && replaceBeforeResources.get('snapshot')?.root === 'workspace'
      && replaceBeforeResources.get('snapshot')?.relativePath === `${WORKSPACE_ID}/snapshot`
      && replaceBeforeResources.get('snapshot')?.beforeHash === replaceBeforeHashes.snapshot
      && replaceAfterResources.get('workspace')?.hash === replaceAfterHashes.workspace
      && replaceAfterResources.get('snapshot')?.hash === replaceAfterHashes.snapshot,
    `before=${replaceBeforeResources.size} after=${replaceAfterResources.size} outcome=${replaceReceipt?.after?.outcome}`);

  const persistedReplaceBytes = replaceReceiptEvidence.ok ? replaceReceiptEvidence.raw : '';
  const encodedTmp = JSON.stringify(tmp).slice(1, -1);
  const returnedProjectionBytes = stableStringify(replaceProjection || null);
  ok('workspace_replace_receipt_evidence_leaks_no_raw_payload_token_or_path',
    !persistedReplaceBytes.includes(replaceRawWorkspaceMarker)
      && !persistedReplaceBytes.includes(SESSION_TOKEN)
      && !persistedReplaceBytes.includes(tmp)
      && !persistedReplaceBytes.includes(tmp.replaceAll('\\', '/'))
      && !persistedReplaceBytes.includes(encodedTmp)
      && !returnedProjectionBytes.includes(replaceRawWorkspaceMarker)
      && !returnedProjectionBytes.includes(SESSION_TOKEN)
      && !returnedProjectionBytes.includes(encodedTmp));

  const beforeReplaceReplay = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const receiptFilesBeforeReplay = actionReceiptFiles();
  const replaceReplay = await req(
    'POST',
    '/api/agent/workspace',
    SESSION_TOKEN,
    replaceProofBody,
    { operationId: replaceProofOperationId },
  );
  const afterReplaceReplay = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  ok('workspace_replace_exact_replay_is_stable_and_non_mutating',
    replaceReplay.status === 200
      && replaceReplay.json?.replayed === true
      && replaceReplay.json?.applied === false
      && stableStringify(replaceReplay.json?.receipt) === stableStringify(replaceProjection)
      && replaceReplay.json?.version === beforeReplaceReplay.json?.version
      && replaceReplay.json?.workspaceHash === beforeReplaceReplay.json?.workspaceHash
      && replaceReplay.json?.snapshotHash === beforeReplaceReplay.json?.snapshotHash
      && stableStringify(replaceReplay.json?.workspace) === stableStringify(beforeReplaceReplay.json?.workspace)
      && workspaceStateFingerprint(afterReplaceReplay) === workspaceStateFingerprint(beforeReplaceReplay)
      && stableStringify(actionReceiptFiles()) === stableStringify(receiptFilesBeforeReplay),
    `status=${replaceReplay.status} replayed=${replaceReplay.json?.replayed}`);

  const beforeReplaceDuplicate = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const receiptFilesBeforeDuplicate = actionReceiptFiles();
  const replaceDuplicate = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
    workspace: { ...beforeReplaceDuplicate.json?.workspace, description: 'W3B1_CHANGED_MATERIAL_FACTS' },
    expectedHead: beforeReplaceDuplicate.json?.workspaceHash,
    expectedSnapshotHash: beforeReplaceDuplicate.json?.snapshotHash,
  }, { operationId: replaceProofOperationId });
  const afterReplaceDuplicate = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  ok('workspace_replace_changed_facts_duplicate_conflicts_without_mutation',
    replaceDuplicate.status === 409
      && replaceDuplicate.json?.success === false
      && replaceDuplicate.json?.code === 'ACTION_RECEIPT_DUPLICATE_CONFLICT'
      && workspaceStateFingerprint(afterReplaceDuplicate) === workspaceStateFingerprint(beforeReplaceDuplicate)
      && stableStringify(actionReceiptFiles()) === stableStringify(receiptFilesBeforeDuplicate),
    `status=${replaceDuplicate.status} code=${replaceDuplicate.json?.code}`);

  // W3B1 merge slice: prove the external response projection against canonical persisted bytes.
  const mergeProofOperationId = 'forge_op_w3b1_merge_proof';
  const mergeRawWorkspaceMarker = 'W3B1_MERGE_RAW_WORKSPACE_PAYLOAD';
  const mergeProofBefore = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const mergeProofBody = {
    changes: { description: mergeRawWorkspaceMarker },
    expectedHead: mergeProofBefore.json?.workspaceHash,
    expectedSnapshotHash: mergeProofBefore.json?.snapshotHash,
  };
  const receiptFilesBeforeMerge = actionReceiptFiles();
  const mergeProof = await req(
    'POST',
    '/api/agent/workspace/merge',
    SESSION_TOKEN,
    mergeProofBody,
    { operationId: mergeProofOperationId },
  );
  const mergeProofAfter = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const mergeProjection = mergeProof.json?.receipt;
  const mergeReceiptEvidence = reopenPersistedActionReceipt(mergeProjection);
  const mergeReceipt = mergeReceiptEvidence.ok ? mergeReceiptEvidence.record : undefined;
  ok('workspace_merge_commits_real_change_and_receipt_projection',
    mergeProof.status === 200
      && mergeProof.json?.success === true
      && mergeProof.json?.applied === true
      && mergeProofAfter.json?.workspace?.description === mergeRawWorkspaceMarker
      && stableStringify(mergeProofAfter.json?.workspace) === stableStringify({
        ...mergeProofBefore.json?.workspace,
        description: mergeRawWorkspaceMarker,
      })
      && workspaceStateFingerprint(mergeProofAfter) !== workspaceStateFingerprint(mergeProofBefore)
      && mergeProof.json?.version === mergeProofAfter.json?.version
      && mergeProof.json?.workspaceHash === mergeProofAfter.json?.workspaceHash
      && mergeProof.json?.snapshotHash === mergeProofAfter.json?.snapshotHash
      && mergeProjection?.status === 'committed'
      && Object.keys(mergeProjection || {}).sort().join(',') === 'hash,id,status'
      && /^ar_[a-f0-9]{64}$/.test(String(mergeProjection?.id || ''))
      && /^[a-f0-9]{64}$/.test(String(mergeProjection?.hash || ''))
      && actionReceiptFiles().length === receiptFilesBeforeMerge.length + 1,
    `status=${mergeProof.status} receipt=${mergeProjection?.status}`);
  ok('workspace_merge_persisted_receipt_is_canonical_and_hash_verified',
    mergeReceiptEvidence.ok
      && mergeReceiptEvidence.canonical === true
      && mergeReceiptEvidence.computedHash === mergeReceipt?.hash
      && mergeReceiptEvidence.projectionMatches === true,
    `reopened=${mergeReceiptEvidence.ok} canonical=${mergeReceiptEvidence.canonical === true}`);
  ok('workspace_merge_persisted_receipt_has_exact_identity',
    mergeReceipt?.schema === 'forge.action-receipt.v1'
      && mergeReceipt?.status === 'committed'
      && mergeReceipt?.capability?.legacyRoute === '/api/agent/workspace/merge'
      && mergeReceipt?.capability?.method === 'POST'
      && mergeReceipt?.metadata?.route === 'POST /api/agent/workspace/merge'
      && mergeReceipt?.authority?.scope === 'workspace'
      && mergeReceipt?.authority?.operationId === mergeProofOperationId
      && mergeReceipt?.authority?.workspaceId === WORKSPACE_ID
      && mergeReceipt?.actor?.kind === 'human'
      && mergeReceipt?.actor?.id === 'studio'
      && mergeReceipt?.client?.channel === 'studio'
      && mergeReceipt?.client?.id === CLIENT_ID
      && mergeReceipt?.client?.version === '2026-07-30.agent.v4',
    `route=${mergeReceipt?.metadata?.route} status=${mergeReceipt?.status}`);

  const mergeBeforeHashes = workspaceReceiptHashes(mergeProofBefore.json?.workspace);
  const mergeAfterHashes = workspaceReceiptHashes(mergeProofAfter.json?.workspace);
  const mergeBeforeResources = new Map((mergeReceipt?.authority?.resources || []).map(resource => [resource.role, resource]));
  const mergeAfterResources = new Map((mergeReceipt?.after?.resources || []).map(resource => [resource.role, resource]));
  ok('workspace_merge_persisted_receipt_has_truthful_paired_resources',
    mergeReceipt?.after?.outcome === 'applied'
      && Array.isArray(mergeReceipt?.authority?.resources)
      && mergeReceipt.authority.resources.length === 2
      && Array.isArray(mergeReceipt?.after?.resources)
      && mergeReceipt.after.resources.length === 2
      && mergeBeforeResources.size === 2
      && mergeAfterResources.size === 2
      && mergeBeforeResources.get('workspace')?.root === 'workspace'
      && mergeBeforeResources.get('workspace')?.relativePath === `${WORKSPACE_ID}/content`
      && mergeBeforeResources.get('workspace')?.beforeHash === mergeBeforeHashes.workspace
      && mergeBeforeResources.get('snapshot')?.root === 'workspace'
      && mergeBeforeResources.get('snapshot')?.relativePath === `${WORKSPACE_ID}/snapshot`
      && mergeBeforeResources.get('snapshot')?.beforeHash === mergeBeforeHashes.snapshot
      && mergeAfterResources.get('workspace')?.hash === mergeAfterHashes.workspace
      && mergeAfterResources.get('snapshot')?.hash === mergeAfterHashes.snapshot,
    `before=${mergeBeforeResources.size} after=${mergeAfterResources.size} outcome=${mergeReceipt?.after?.outcome}`);

  const persistedMergeBytes = mergeReceiptEvidence.ok ? mergeReceiptEvidence.raw : '';
  const returnedMergeProjectionBytes = stableStringify(mergeProjection || null);
  const mergeEvidenceBytes = `${persistedMergeBytes}\n${returnedMergeProjectionBytes}`;
  const mergeEvidenceNeedles = [
    mergeRawWorkspaceMarker,
    JSON.stringify(mergeRawWorkspaceMarker).slice(1, -1),
    SESSION_TOKEN,
    JSON.stringify(SESSION_TOKEN).slice(1, -1),
    tmp,
    tmp.replaceAll('\\', '/'),
    JSON.stringify(tmp).slice(1, -1),
    JSON.stringify(tmp.replaceAll('\\', '/')).slice(1, -1),
  ];
  ok('workspace_merge_receipt_evidence_leaks_no_raw_payload_token_or_path',
    mergeEvidenceNeedles.every(needle => !mergeEvidenceBytes.includes(needle)));

  const beforeMergeReplay = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const receiptFilesBeforeMergeReplay = actionReceiptFiles();
  const mergeReplay = await req(
    'POST',
    '/api/agent/workspace/merge',
    SESSION_TOKEN,
    mergeProofBody,
    { operationId: mergeProofOperationId },
  );
  const afterMergeReplay = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  ok('workspace_merge_exact_replay_is_stable_and_non_mutating',
    mergeReplay.status === 200
      && mergeReplay.json?.replayed === true
      && mergeReplay.json?.applied === false
      && stableStringify(mergeReplay.json?.receipt) === stableStringify(mergeProjection)
      && workspaceStateFingerprint(afterMergeReplay) === workspaceStateFingerprint(beforeMergeReplay)
      && stableStringify(actionReceiptFiles()) === stableStringify(receiptFilesBeforeMergeReplay),
    `status=${mergeReplay.status} replayed=${mergeReplay.json?.replayed}`);

  const beforeMergeDuplicate = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const receiptFilesBeforeDuplicateMerge = actionReceiptFiles();
  const mergeDuplicate = await req('POST', '/api/agent/workspace/merge', SESSION_TOKEN, {
    changes: { description: 'W3B1_MERGE_CHANGED_MATERIAL_FACTS' },
    expectedHead: beforeMergeDuplicate.json?.workspaceHash,
    expectedSnapshotHash: beforeMergeDuplicate.json?.snapshotHash,
  }, { operationId: mergeProofOperationId });
  const afterMergeDuplicate = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  ok('workspace_merge_changed_facts_duplicate_conflicts_without_mutation',
    mergeDuplicate.status === 409
      && mergeDuplicate.json?.success === false
      && mergeDuplicate.json?.code === 'ACTION_RECEIPT_DUPLICATE_CONFLICT'
      && workspaceStateFingerprint(afterMergeDuplicate) === workspaceStateFingerprint(beforeMergeDuplicate)
      && stableStringify(actionReceiptFiles()) === stableStringify(receiptFilesBeforeDuplicateMerge),
    `status=${mergeDuplicate.status} code=${mergeDuplicate.json?.code}`);

  const staleReceiptOperationId = 'forge_op_w3b1_stale_receipt';
  const staleReceiptExternalOperationId = 'forge_op_w3b1_stale_external';
  const staleReceiptBaseline = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const receiptFilesBeforeStaleReceiptExternal = actionReceiptFiles();
  const staleReceiptExternal = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
    workspace: { ...staleReceiptBaseline.json?.workspace, description: 'W3B1_STALE_RECEIPT_EXTERNAL_CHANGE' },
    expectedHead: staleReceiptBaseline.json?.workspaceHash,
    expectedSnapshotHash: staleReceiptBaseline.json?.snapshotHash,
  }, { operationId: staleReceiptExternalOperationId });
  const afterStaleReceiptExternal = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const staleReceiptExternalProjection = staleReceiptExternal.json?.receipt;
  const staleReceiptExternalEvidence = reopenPersistedActionReceipt(staleReceiptExternalProjection);
  ok('workspace_stale_receipt_external_change_established',
    staleReceiptExternal.status === 200
      && staleReceiptExternal.json?.applied === true
      && Object.keys(staleReceiptExternalProjection || {}).sort().join(',') === 'hash,id,status'
      && staleReceiptExternalProjection?.status === 'committed'
      && staleReceiptExternalEvidence.ok
      && staleReceiptExternalEvidence.projectionMatches === true
      && afterStaleReceiptExternal.json?.workspace?.description === 'W3B1_STALE_RECEIPT_EXTERNAL_CHANGE'
      && workspaceStateFingerprint(afterStaleReceiptExternal) !== workspaceStateFingerprint(staleReceiptBaseline)
      && actionReceiptFiles().length === receiptFilesBeforeStaleReceiptExternal.length + 1,
    `status=${staleReceiptExternal.status} receipt=${staleReceiptExternalProjection?.status}`);

  const staleReceiptBody = {
    workspace: { ...staleReceiptBaseline.json?.workspace, description: 'W3B1_STALE_RECEIPT_FAILED_ATTEMPT' },
    expectedHead: staleReceiptBaseline.json?.workspaceHash,
    expectedSnapshotHash: staleReceiptBaseline.json?.snapshotHash,
  };
  const beforeStaleReceiptAttempt = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const receiptFilesBeforeStaleReceipt = actionReceiptFiles();
  const staleReceiptAttempt = await req(
    'POST',
    '/api/agent/workspace',
    SESSION_TOKEN,
    staleReceiptBody,
    { operationId: staleReceiptOperationId },
  );
  const afterStaleReceiptAttempt = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const staleReceiptProjection = staleReceiptAttempt.json?.receipt;
  const staleReceiptEvidence = reopenPersistedActionReceipt(staleReceiptProjection);
  const staleReceipt = staleReceiptEvidence.ok ? staleReceiptEvidence.record : undefined;
  ok('workspace_stale_receipt_failed_projection_persisted',
    staleReceiptAttempt.status === 409
      && staleReceiptAttempt.json?.error === 'head_conflict'
      && Object.keys(staleReceiptProjection || {}).sort().join(',') === 'hash,id,status'
      && staleReceiptProjection?.status === 'failed'
      && workspaceStateFingerprint(afterStaleReceiptAttempt) === workspaceStateFingerprint(beforeStaleReceiptAttempt)
      && actionReceiptFiles().length === receiptFilesBeforeStaleReceipt.length + 1,
    `status=${staleReceiptAttempt.status} error=${staleReceiptAttempt.json?.error} receipt=${staleReceiptProjection?.status}`);
  ok('workspace_stale_receipt_failed_persisted_canonical_hash_valid',
    staleReceiptEvidence.ok
      && staleReceiptEvidence.canonical === true
      && staleReceiptEvidence.computedHash === staleReceipt?.hash
      && staleReceiptEvidence.projectionMatches === true
      && staleReceipt?.status === 'failed'
      && staleReceipt?.authority?.operationId === staleReceiptOperationId
      && staleReceipt?.validation?.status === 'failed',
    `reopened=${staleReceiptEvidence.ok} canonical=${staleReceiptEvidence.canonical === true}`);

  const beforeStaleReceiptReplay = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const receiptFilesBeforeStaleReceiptReplay = actionReceiptFiles();
  const staleReceiptReplay = await req(
    'POST',
    '/api/agent/workspace',
    SESSION_TOKEN,
    staleReceiptBody,
    { operationId: staleReceiptOperationId },
  );
  const afterStaleReceiptReplay = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const staleReceiptReplayProjection = staleReceiptReplay.json?.receipt;
  const staleReceiptReplayEvidence = reopenPersistedActionReceipt(staleReceiptReplayProjection);
  ok('workspace_stale_receipt_failed_replay_is_stable_nonmutating',
    staleReceiptReplay.status === 409
      && staleReceiptReplay.json?.replayed === true
      && Object.keys(staleReceiptReplayProjection || {}).sort().join(',') === 'hash,id,status'
      && staleReceiptReplayProjection?.status === 'failed'
      && stableStringify(staleReceiptReplayProjection) === stableStringify(staleReceiptProjection)
      && staleReceiptReplayEvidence.ok
      && staleReceiptReplayEvidence.projectionMatches === true
      && workspaceStateFingerprint(afterStaleReceiptReplay) === workspaceStateFingerprint(beforeStaleReceiptReplay)
      && stableStringify(actionReceiptFiles()) === stableStringify(receiptFilesBeforeStaleReceiptReplay),
    `status=${staleReceiptReplay.status} replayed=${staleReceiptReplay.json?.replayed}`);

  const invalidBodyReceiptOperationId = 'forge_op_w3b1_invalid_body_receipt';
  const beforeInvalidBodyReceipt = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const receiptFilesBeforeInvalidBodyReceipt = actionReceiptFiles();
  const invalidBodyReceiptAttempt = await req(
    'POST',
    '/api/agent/workspace',
    SESSION_TOKEN,
    {},
    { operationId: invalidBodyReceiptOperationId },
  );
  const afterInvalidBodyReceipt = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const invalidBodyReceiptProjection = invalidBodyReceiptAttempt.json?.receipt;
  const invalidBodyReceiptEvidence = reopenPersistedActionReceipt(invalidBodyReceiptProjection);
  const invalidBodyReceipt = invalidBodyReceiptEvidence.ok ? invalidBodyReceiptEvidence.record : undefined;
  ok('workspace_invalid_body_receipt_failed_projection_persisted',
    invalidBodyReceiptAttempt.status === 400
      && invalidBodyReceiptAttempt.json?.error === "Missing required 'workspace' body parameter."
      && Object.keys(invalidBodyReceiptProjection || {}).sort().join(',') === 'hash,id,status'
      && invalidBodyReceiptProjection?.status === 'failed'
      && workspaceStateFingerprint(afterInvalidBodyReceipt) === workspaceStateFingerprint(beforeInvalidBodyReceipt)
      && actionReceiptFiles().length === receiptFilesBeforeInvalidBodyReceipt.length + 1,
    `status=${invalidBodyReceiptAttempt.status} receipt=${invalidBodyReceiptProjection?.status}`);
  const invalidBodyReceiptEvidenceBytes = `${invalidBodyReceiptEvidence.ok ? invalidBodyReceiptEvidence.raw : ''}\n${stableStringify(invalidBodyReceiptProjection || null)}`;
  const invalidBodyReceiptEvidenceNeedles = [
    SESSION_TOKEN,
    JSON.stringify(SESSION_TOKEN).slice(1, -1),
    tmp,
    tmp.replaceAll('\\', '/'),
    JSON.stringify(tmp).slice(1, -1),
    JSON.stringify(tmp.replaceAll('\\', '/')).slice(1, -1),
  ];
  ok('workspace_invalid_body_receipt_is_canonical_hash_valid_and_identity_bound',
    invalidBodyReceiptEvidence.ok
      && invalidBodyReceiptEvidence.canonical === true
      && invalidBodyReceiptEvidence.computedHash === invalidBodyReceipt?.hash
      && invalidBodyReceiptEvidence.projectionMatches === true
      && invalidBodyReceipt?.status === 'failed'
      && invalidBodyReceipt?.validation?.status === 'failed'
      && invalidBodyReceipt?.authority?.operationId === invalidBodyReceiptOperationId
      && invalidBodyReceipt?.capability?.legacyRoute === '/api/agent/workspace'
      && invalidBodyReceipt?.capability?.method === 'POST'
      && invalidBodyReceipt?.metadata?.route === 'POST /api/agent/workspace'
      && invalidBodyReceiptEvidenceNeedles.every(needle => !invalidBodyReceiptEvidenceBytes.includes(needle)),
    `reopened=${invalidBodyReceiptEvidence.ok} canonical=${invalidBodyReceiptEvidence.canonical === true}`);

  const mergeDryRunReceiptOperationId = 'forge_op_w3b1_merge_dry_run_receipt';
  const mergeDryRunReceiptMarker = 'W3B1_MERGE_DRY_RUN_PROPOSED_DESCRIPTION';
  const mergeDryRunReceiptBefore = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const receiptFilesBeforeMergeDryRunReceipt = actionReceiptFiles();
  const mergeDryRunReceiptAttempt = await req(
    'POST',
    '/api/agent/workspace/merge',
    SESSION_TOKEN,
    {
      changes: { description: mergeDryRunReceiptMarker },
      expectedHead: mergeDryRunReceiptBefore.json?.workspaceHash,
      expectedSnapshotHash: mergeDryRunReceiptBefore.json?.snapshotHash,
      dryRun: true,
    },
    { operationId: mergeDryRunReceiptOperationId },
  );
  const mergeDryRunReceiptAfter = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const mergeDryRunReceiptProjection = mergeDryRunReceiptAttempt.json?.receipt;
  const mergeDryRunReceiptEvidence = reopenPersistedActionReceipt(mergeDryRunReceiptProjection);
  const mergeDryRunReceipt = mergeDryRunReceiptEvidence.ok ? mergeDryRunReceiptEvidence.record : undefined;
  ok('workspace_merge_dry_run_receipt_committed_projection_no_mutation',
    mergeDryRunReceiptAttempt.status === 200
      && mergeDryRunReceiptAttempt.json?.dryRun === true
      && mergeDryRunReceiptAttempt.json?.applied === false
      && mergeDryRunReceiptAttempt.json?.version === mergeDryRunReceiptBefore.json?.version
      && mergeDryRunReceiptAttempt.json?.workspaceId === mergeDryRunReceiptBefore.json?.workspaceId
      && stableStringify(mergeDryRunReceiptAttempt.json?.previewWorkspace) === stableStringify({ ...mergeDryRunReceiptBefore.json?.workspace, description: mergeDryRunReceiptMarker })
      && !Object.prototype.hasOwnProperty.call(mergeDryRunReceiptAttempt.json || {}, 'workspace')
      && mergeDryRunReceiptAfter.json?.version === mergeDryRunReceiptBefore.json?.version
      && workspaceStateFingerprint(mergeDryRunReceiptAfter) === workspaceStateFingerprint(mergeDryRunReceiptBefore)
      && !Object.prototype.hasOwnProperty.call(mergeDryRunReceiptAttempt.json || {}, 'recovery')
      && Object.keys(mergeDryRunReceiptProjection || {}).sort().join(',') === 'hash,id,status'
      && mergeDryRunReceiptProjection?.status === 'committed'
      && actionReceiptFiles().length === receiptFilesBeforeMergeDryRunReceipt.length + 1,
    `status=${mergeDryRunReceiptAttempt.status} dryRun=${mergeDryRunReceiptAttempt.json?.dryRun} receipt=${mergeDryRunReceiptProjection?.status}`);
  const mergeDryRunReceiptAuthorityResources = new Map((mergeDryRunReceipt?.authority?.resources || []).map(resource => [resource.role, resource]));
  const mergeDryRunReceiptAfterResources = new Map((mergeDryRunReceipt?.after?.resources || []).map(resource => [resource.role, resource]));
  const mergeDryRunReceiptRoles = ['workspace', 'snapshot'];
  ok('workspace_merge_dry_run_receipt_is_canonical_no_change_and_identity_bound',
    mergeDryRunReceiptEvidence.ok
      && mergeDryRunReceiptEvidence.canonical === true
      && mergeDryRunReceiptEvidence.computedHash === mergeDryRunReceipt?.hash
      && mergeDryRunReceiptEvidence.projectionMatches === true
      && mergeDryRunReceipt?.status === 'committed'
      && mergeDryRunReceipt?.authority?.operationId === mergeDryRunReceiptOperationId
      && mergeDryRunReceipt?.capability?.legacyRoute === '/api/agent/workspace/merge'
      && mergeDryRunReceipt?.capability?.method === 'POST'
      && mergeDryRunReceipt?.metadata?.route === 'POST /api/agent/workspace/merge'
      && mergeDryRunReceipt?.after?.outcome === 'no_change'
      && mergeDryRunReceipt?.rollback?.required === false
      && mergeDryRunReceiptAuthorityResources.size === 2
      && mergeDryRunReceiptAfterResources.size === 2
      && mergeDryRunReceiptRoles.every(role => mergeDryRunReceiptAuthorityResources.has(role) && mergeDryRunReceiptAfterResources.has(role))
      && mergeDryRunReceiptRoles.every(role => mergeDryRunReceiptAfterResources.get(role)?.hash === mergeDryRunReceiptAuthorityResources.get(role)?.beforeHash),
    `reopened=${mergeDryRunReceiptEvidence.ok} outcome=${mergeDryRunReceipt?.after?.outcome}`);

  const mergeNoChangeReceiptOperationId = 'forge_op_w3b1_merge_no_change_receipt';
  const mergeNoChangeReceiptBefore = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const mergeNoChangeReceiptDescription = mergeNoChangeReceiptBefore.json?.workspace?.description;
  const receiptFilesBeforeMergeNoChangeReceipt = actionReceiptFiles();
  const mergeNoChangeReceiptAttempt = await req(
    'POST',
    '/api/agent/workspace/merge',
    SESSION_TOKEN,
    {
      changes: { description: mergeNoChangeReceiptDescription },
      expectedHead: mergeNoChangeReceiptBefore.json?.workspaceHash,
      expectedSnapshotHash: mergeNoChangeReceiptBefore.json?.snapshotHash,
    },
    { operationId: mergeNoChangeReceiptOperationId },
  );
  const mergeNoChangeReceiptAfter = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const mergeNoChangeReceiptProjection = mergeNoChangeReceiptAttempt.json?.receipt;
  const mergeNoChangeReceiptEvidence = reopenPersistedActionReceipt(mergeNoChangeReceiptProjection);
  const mergeNoChangeReceipt = mergeNoChangeReceiptEvidence.ok ? mergeNoChangeReceiptEvidence.record : undefined;
  ok('workspace_merge_no_change_receipt_committed_projection_no_mutation',
    mergeNoChangeReceiptAttempt.status === 200
      && mergeNoChangeReceiptAttempt.json?.applied === false
      && mergeNoChangeReceiptAttempt.json?.dryRun !== true
      && mergeNoChangeReceiptAttempt.json?.version === mergeNoChangeReceiptBefore.json?.version
      && mergeNoChangeReceiptAttempt.json?.workspaceHash === mergeNoChangeReceiptBefore.json?.workspaceHash
      && mergeNoChangeReceiptAttempt.json?.snapshotHash === mergeNoChangeReceiptBefore.json?.snapshotHash
      && stableStringify(mergeNoChangeReceiptAttempt.json?.workspace) === stableStringify(mergeNoChangeReceiptBefore.json?.workspace)
      && mergeNoChangeReceiptAfter.json?.version === mergeNoChangeReceiptBefore.json?.version
      && mergeNoChangeReceiptAfter.json?.workspaceHash === mergeNoChangeReceiptBefore.json?.workspaceHash
      && mergeNoChangeReceiptAfter.json?.snapshotHash === mergeNoChangeReceiptBefore.json?.snapshotHash
      && stableStringify(mergeNoChangeReceiptAfter.json?.workspace) === stableStringify(mergeNoChangeReceiptBefore.json?.workspace)
      && workspaceStateFingerprint(mergeNoChangeReceiptAfter) === workspaceStateFingerprint(mergeNoChangeReceiptBefore)
      && !Object.prototype.hasOwnProperty.call(mergeNoChangeReceiptAttempt.json || {}, 'recovery')
      && Object.keys(mergeNoChangeReceiptProjection || {}).sort().join(',') === 'hash,id,status'
      && mergeNoChangeReceiptProjection?.status === 'committed'
      && actionReceiptFiles().length === receiptFilesBeforeMergeNoChangeReceipt.length + 1,
    `status=${mergeNoChangeReceiptAttempt.status} applied=${mergeNoChangeReceiptAttempt.json?.applied} receipt=${mergeNoChangeReceiptProjection?.status}`);
  const mergeNoChangeReceiptAuthorityResources = new Map((mergeNoChangeReceipt?.authority?.resources || []).map(resource => [resource.role, resource]));
  const mergeNoChangeReceiptAfterResources = new Map((mergeNoChangeReceipt?.after?.resources || []).map(resource => [resource.role, resource]));
  const mergeNoChangeReceiptRoles = ['workspace', 'snapshot'];
  ok('workspace_merge_no_change_receipt_is_canonical_no_change_and_identity_bound',
    mergeNoChangeReceiptEvidence.ok
      && mergeNoChangeReceiptEvidence.canonical === true
      && mergeNoChangeReceiptEvidence.computedHash === mergeNoChangeReceipt?.hash
      && mergeNoChangeReceiptEvidence.projectionMatches === true
      && mergeNoChangeReceipt?.status === 'committed'
      && mergeNoChangeReceipt?.authority?.operationId === mergeNoChangeReceiptOperationId
      && mergeNoChangeReceipt?.capability?.legacyRoute === '/api/agent/workspace/merge'
      && mergeNoChangeReceipt?.capability?.method === 'POST'
      && mergeNoChangeReceipt?.metadata?.route === 'POST /api/agent/workspace/merge'
      && mergeNoChangeReceipt?.after?.outcome === 'no_change'
      && mergeNoChangeReceipt?.rollback?.required === false
      && Array.isArray(mergeNoChangeReceipt?.authority?.resources)
      && mergeNoChangeReceipt.authority.resources.length === 2
      && Array.isArray(mergeNoChangeReceipt?.after?.resources)
      && mergeNoChangeReceipt.after.resources.length === 2
      && mergeNoChangeReceiptAuthorityResources.size === 2
      && mergeNoChangeReceiptAfterResources.size === 2
      && mergeNoChangeReceiptRoles.every(role => {
        const expectedPath = role === 'workspace' ? `${WORKSPACE_ID}/content` : `${WORKSPACE_ID}/snapshot`;
        const authority = mergeNoChangeReceiptAuthorityResources.get(role);
        const after = mergeNoChangeReceiptAfterResources.get(role);
        return authority?.root === 'workspace'
          && authority?.relativePath === expectedPath
          && after?.root === 'workspace'
          && after?.relativePath === expectedPath
          && after?.hash === authority?.beforeHash;
      }),
    `reopened=${mergeNoChangeReceiptEvidence.ok} outcome=${mergeNoChangeReceipt?.after?.outcome}`);

  // W3B1 snapshot-restore Phase A: one contained changed restore proves the receipt,
  // recovery, addressed workspace, and source/live-fixture boundaries.
  const snapshotRestoreModId = 'w3b1_restore_phase_a';
  const snapshotRestoreName = 'snapshot_w3b1_restore_phase_a.json';
  const snapshotRestorePath = path.join(safeWorkspace, snapshotRestoreModId, '.snapshots', snapshotRestoreName);
  const snapshotRestoreRedactionMarker = 'W3B1_RESTORE_RAW_REDACTION_MARKER';
  const snapshotRestoreTarget = {
    ...mergeNoChangeReceiptBefore.json?.workspace,
    id: 'snapshot_restore_phase_a_target',
    snapshotRestoreRedactionMarker,
  };
  const snapshotRestoreEnvelope = {
    savedAt: '2026-08-06T12:34:56.000Z',
    name: 'W3B1 Phase A Snapshot Restore',
    modId: snapshotRestoreModId,
    workspace: snapshotRestoreTarget,
  };
  fs.mkdirSync(path.dirname(snapshotRestorePath), { recursive: true });
  fs.writeFileSync(snapshotRestorePath, JSON.stringify(snapshotRestoreEnvelope), 'utf8');
  const snapshotRestoreSourceBytesBefore = fs.readFileSync(snapshotRestorePath);
  const snapshotRestoreLiveExtensionsBefore = regularTreeHash(liveExtensions);
  const snapshotRestoreWorkspaceBefore = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const snapshotRestoreReceiptFilesBefore = actionReceiptFiles();
  const snapshotRestoreRecoveryRoot = path.join(dataDir, 'recoveries');
  const snapshotRestoreRecoveryState = () => {
    const files = [];
    const entries = [];
    if (!fs.existsSync(snapshotRestoreRecoveryRoot)) return { files, entries };
    for (const entry of fs.readdirSync(snapshotRestoreRecoveryRoot, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isDirectory()) continue;
      entries.push(entry.name);
      const visit = (dir, relativeDir) => {
        for (const childEntry of fs.readdirSync(dir, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
          const relative = path.join(relativeDir, childEntry.name);
          const absolute = path.join(dir, childEntry.name);
          if (childEntry.isDirectory()) visit(absolute, relative);
          else if (childEntry.isFile()) files.push(relative.replace(/\\/g, '/'));
        }
      };
      visit(path.join(snapshotRestoreRecoveryRoot, entry.name), entry.name);
    }
    return { files: files.sort(), entries };
  };
  const snapshotRestoreRecoveryBefore = snapshotRestoreRecoveryState();
  const snapshotRestoreOperationId = 'forge_op_w3b1_restore_phase_a';
  const snapshotRestoreRequestBody = {
    modId: snapshotRestoreModId,
    snapshotName: snapshotRestoreName,
    expectedHead: snapshotRestoreWorkspaceBefore.json?.workspaceHash,
    expectedSnapshotHash: snapshotRestoreWorkspaceBefore.json?.snapshotHash,
    expectedVersion: snapshotRestoreWorkspaceBefore.json?.version,
  };
  const snapshotRestoreAttempt = await req(
    'POST',
    '/api/fs/restore-snapshot',
    SESSION_TOKEN,
    snapshotRestoreRequestBody,
    { operationId: snapshotRestoreOperationId },
  );
  const snapshotRestoreWorkspaceAfter = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const snapshotRestoreProjection = snapshotRestoreAttempt.json?.receipt;
  const snapshotRestoreReceiptEvidence = reopenPersistedActionReceipt(snapshotRestoreProjection);
  const snapshotRestoreReceipt = snapshotRestoreReceiptEvidence.ok ? snapshotRestoreReceiptEvidence.record : undefined;
  const snapshotRestoreRecoveryAfter = snapshotRestoreRecoveryState();
  const snapshotRestoreNewRecoveryEntries = snapshotRestoreRecoveryAfter.entries.filter(entry => !snapshotRestoreRecoveryBefore.entries.includes(entry));
  const snapshotRestoreNewReceiptFiles = actionReceiptFiles().filter(file => !snapshotRestoreReceiptFilesBefore.includes(file));
  const snapshotRestoreBeforeHashes = workspaceReceiptHashes(snapshotRestoreWorkspaceBefore.json?.workspace);
  const snapshotRestoreAfterHashes = workspaceReceiptHashes(snapshotRestoreWorkspaceAfter.json?.workspace);
  const snapshotRestoreBeforeResources = snapshotRestoreReceipt?.authority?.resources || [];
  const snapshotRestoreAfterResourceList = snapshotRestoreReceipt?.after?.resources || [];
  const snapshotRestoreBeforeResourceMap = new Map(snapshotRestoreBeforeResources.map(resource => [resource.role, resource]));
  const snapshotRestoreAfterResources = new Map((snapshotRestoreReceipt?.after?.resources || []).map(resource => [resource.role, resource]));
  const snapshotRestorePairedResourcesAreCanonical = snapshotRestoreBeforeResources.length === 2
    && snapshotRestoreAfterResourceList.length === 2
    && snapshotRestoreBeforeResourceMap.size === 2
    && snapshotRestoreAfterResources.size === 2
    && ['workspace', 'snapshot'].every(role => {
      const relativePath = role === 'workspace' ? `${WORKSPACE_ID}/content` : `${WORKSPACE_ID}/snapshot`;
      const before = snapshotRestoreBeforeResourceMap.get(role);
      const after = snapshotRestoreAfterResources.get(role);
      return before?.root === 'workspace'
        && before?.relativePath === relativePath
        && before?.beforeHash === snapshotRestoreBeforeHashes[role]
        && after?.root === 'workspace'
        && after?.relativePath === relativePath
        && after?.hash === snapshotRestoreAfterHashes[role];
    });
  const snapshotRestoreRecoveryRecordPath = path.join(snapshotRestoreRecoveryRoot, String(snapshotRestoreProjection?.id || ''), 'record.json');
  let snapshotRestoreRecoveryRecordRaw = '';
  try { snapshotRestoreRecoveryRecordRaw = fs.readFileSync(snapshotRestoreRecoveryRecordPath, 'utf8'); } catch { /* response assertions report missing recovery truth */ }
  const snapshotRestoreSourceText = snapshotRestoreSourceBytesBefore.toString('utf8');
  const snapshotRestoreEvidenceText = stableStringify({
    returned: snapshotRestoreAttempt.json,
    readback: snapshotRestoreWorkspaceAfter.json,
    projection: snapshotRestoreProjection,
    persistedReceipt: snapshotRestoreReceiptEvidence.raw,
    recoveryRecord: snapshotRestoreRecoveryRecordRaw,
  });
  const snapshotRestoreForbiddenEvidence = [
    snapshotRestorePath,
    snapshotRestorePath.replaceAll('\\', '/'),
    tmp,
    tmp.replaceAll('\\', '/'),
    liveExtensions,
    liveExtensions.replaceAll('\\', '/'),
    SESSION_TOKEN,
    snapshotRestoreSourceText,
    snapshotRestoreSourceBytesBefore.toString('base64'),
    snapshotRestoreRedactionMarker,
  ].filter(Boolean);
  const snapshotRestoreChangedReceiptDiagnostic = {
    projectionShape: snapshotRestoreProjection !== undefined
      && Object.keys(snapshotRestoreProjection).sort().join(',') === 'hash,id,status'
      && snapshotRestoreProjection.status === 'committed',
    receiptReopen: snapshotRestoreReceiptEvidence.ok
      && snapshotRestoreReceiptEvidence.canonical === true
      && snapshotRestoreReceiptEvidence.computedHash === snapshotRestoreReceipt?.hash
      && snapshotRestoreReceiptEvidence.projectionMatches === true,
    actor: snapshotRestoreReceipt?.actor?.kind === 'human' && snapshotRestoreReceipt?.actor?.id === 'studio',
    client: snapshotRestoreReceipt?.client?.channel === 'studio'
      && snapshotRestoreReceipt?.client?.id === CLIENT_ID
      && snapshotRestoreReceipt?.client?.version === '2026-07-30.agent.v4',
    capability: snapshotRestoreReceipt?.capability?.legacyRoute === '/api/fs/restore-snapshot'
      && snapshotRestoreReceipt?.capability?.method === 'POST'
      && snapshotRestoreReceipt?.capability?.reviewed === true
      && typeof snapshotRestoreReceipt?.capability?.reviewRef === 'string',
    metadata: stableStringify(snapshotRestoreReceipt?.metadata) === stableStringify({
      operation: 'restore', route: 'POST /api/fs/restore-snapshot', mode: 'restore',
    }),
    authority: snapshotRestoreReceipt?.authority?.scope === 'workspace'
      && snapshotRestoreReceipt?.authority?.workspaceId === WORKSPACE_ID,
    pairedResources: snapshotRestorePairedResourcesAreCanonical,
    inputHashes: /^[a-f0-9]{64}$/.test(String(snapshotRestoreReceipt?.input?.requestHash || ''))
      && /^[a-f0-9]{64}$/.test(String(snapshotRestoreReceipt?.input?.beforeHash || '')),
    effect: snapshotRestoreReceipt?.effects?.declared?.length === 1
      && snapshotRestoreReceipt?.effects?.declared?.[0]?.id === 'workspace-write'
      && snapshotRestoreReceipt?.effects?.declared?.[0]?.operation === 'restore'
      && snapshotRestoreReceipt?.effects?.declared?.[0]?.resource?.role === 'workspace'
      && snapshotRestoreReceipt?.effects?.declared?.[0]?.reversible === true,
    rollback: snapshotRestoreReceipt?.rollback?.required === true
      && snapshotRestoreReceipt?.rollback?.mode === 'recovery'
      && snapshotRestoreReceipt?.rollback?.reference === snapshotRestoreProjection?.id,
    outcomeAndOperation: snapshotRestoreReceipt?.after?.outcome === 'applied'
      && snapshotRestoreReceipt?.authority?.operationId === snapshotRestoreOperationId,
    responseHashes: snapshotRestoreAttempt.json?.workspaceHash === snapshotRestoreWorkspaceAfter.json?.workspaceHash
      && snapshotRestoreAttempt.json?.snapshotHash === snapshotRestoreWorkspaceAfter.json?.snapshotHash
      && snapshotRestoreAfterResources.get('workspace')?.hash === snapshotRestoreAfterHashes.workspace
      && snapshotRestoreAfterResources.get('snapshot')?.hash === snapshotRestoreAfterHashes.snapshot,
    receiptInventory: snapshotRestoreNewReceiptFiles.length === 1
      && snapshotRestoreNewReceiptFiles[0] === `${snapshotRestoreProjection?.id}.json`,
    recoveryProjectionShapeAndHashes: snapshotRestoreAttempt.json?.recovery !== undefined
      && Object.keys(snapshotRestoreAttempt.json.recovery).sort().join(',') === 'createdAt,expectedCurrentHash,expectedCurrentSnapshotHash,expiresAt,id,kind,summary'
      && snapshotRestoreAttempt.json.recovery.id === snapshotRestoreProjection?.id
      && snapshotRestoreAttempt.json.recovery.kind === 'workspace'
      && /^[a-f0-9]{64}$/.test(String(snapshotRestoreAttempt.json.recovery.expectedCurrentHash || ''))
      && /^[a-f0-9]{64}$/.test(String(snapshotRestoreAttempt.json.recovery.expectedCurrentSnapshotHash || '')),
    recoveryRetention: snapshotRestoreNewRecoveryEntries.length === 1
      && snapshotRestoreNewRecoveryEntries[0] === snapshotRestoreProjection?.id
      && snapshotRestoreRecoveryAfter.entries.includes(snapshotRestoreProjection?.id)
      && snapshotRestoreRecoveryAfter.entries
        .filter(entry => entry !== snapshotRestoreProjection?.id)
        .every(entry => snapshotRestoreRecoveryBefore.entries.includes(entry))
      && snapshotRestoreRecoveryBefore.entries
        .filter(entry => !snapshotRestoreRecoveryAfter.entries.includes(entry)).length <= 1
      && snapshotRestoreRecoveryAfter.entries.length === snapshotRestoreRecoveryAfter.entries
        .filter(entry => entry !== snapshotRestoreProjection?.id && snapshotRestoreRecoveryBefore.entries.includes(entry)).length + 1,
    redaction: snapshotRestoreForbiddenEvidence.every(needle => !snapshotRestoreEvidenceText.includes(needle)),
    evidenceHits: snapshotRestoreForbiddenEvidence
      .map((needle, index) => snapshotRestoreEvidenceText.includes(needle) ? index : null)
      .filter(index => index !== null),
    beforeResourceRoles: snapshotRestoreBeforeResources.map(resource => resource.role),
    afterResourceRoles: snapshotRestoreAfterResourceList.map(resource => resource.role),
  };
  ok('workspace_snapshot_restore_changed_commits_one_version_and_preserves_addressed_id',
    snapshotRestoreAttempt.status === 200
      && snapshotRestoreAttempt.json?.success === true
      && snapshotRestoreAttempt.json?.status === 'SUCCESS'
      && snapshotRestoreAttempt.json?.applied === true
      && snapshotRestoreAttempt.json?.replayed === false
      && Number.isSafeInteger(snapshotRestoreWorkspaceBefore.json?.version)
      && Number.isSafeInteger(snapshotRestoreAttempt.json?.version)
      && snapshotRestoreAttempt.json.version > snapshotRestoreWorkspaceBefore.json.version
      && snapshotRestoreAttempt.json?.workspaceId === WORKSPACE_ID
      && snapshotRestoreAttempt.json?.workspace?.id === snapshotRestoreTarget.id
      && snapshotRestoreAttempt.json?.workspace?.description === snapshotRestoreTarget.description
      && Number.isSafeInteger(snapshotRestoreWorkspaceAfter.json?.version)
      && snapshotRestoreWorkspaceAfter.json.version === snapshotRestoreAttempt.json.version
      && snapshotRestoreWorkspaceAfter.json?.workspaceId === WORKSPACE_ID
      && snapshotRestoreWorkspaceAfter.json?.workspace?.id === snapshotRestoreTarget.id
      && snapshotRestoreWorkspaceAfter.json?.workspace?.description === snapshotRestoreTarget.description,
    `status=${snapshotRestoreAttempt.status} version=${snapshotRestoreAttempt.json?.version}`);
  ok('workspace_snapshot_restore_changed_receipt_and_recovery_are_canonical',
     snapshotRestoreChangedReceiptDiagnostic.projectionShape
       && snapshotRestoreChangedReceiptDiagnostic.receiptReopen
       && snapshotRestoreChangedReceiptDiagnostic.actor
       && snapshotRestoreChangedReceiptDiagnostic.client
       && snapshotRestoreChangedReceiptDiagnostic.capability
       && snapshotRestoreChangedReceiptDiagnostic.metadata
       && snapshotRestoreChangedReceiptDiagnostic.authority
       && snapshotRestoreChangedReceiptDiagnostic.pairedResources
       && snapshotRestoreChangedReceiptDiagnostic.inputHashes
       && snapshotRestoreChangedReceiptDiagnostic.effect
       && snapshotRestoreChangedReceiptDiagnostic.rollback
       && snapshotRestoreChangedReceiptDiagnostic.outcomeAndOperation
       && snapshotRestoreChangedReceiptDiagnostic.responseHashes
       && snapshotRestoreChangedReceiptDiagnostic.receiptInventory
       && snapshotRestoreChangedReceiptDiagnostic.recoveryProjectionShapeAndHashes
       && snapshotRestoreChangedReceiptDiagnostic.recoveryRetention
       && snapshotRestoreChangedReceiptDiagnostic.redaction,
     `receipt=${snapshotRestoreProjection?.status} recovery=${snapshotRestoreAttempt.json?.recovery?.kind} diagnostic=${JSON.stringify(snapshotRestoreChangedReceiptDiagnostic)}`);
  ok('workspace_snapshot_restore_source_and_live_fixture_are_unchanged',
    Buffer.compare(fs.readFileSync(snapshotRestorePath), snapshotRestoreSourceBytesBefore) === 0
      && regularTreeHash(liveExtensions) === snapshotRestoreLiveExtensionsBefore
      && snapshotRestoreRecoveryAfter.files.length >= snapshotRestoreRecoveryBefore.files.length
      && snapshotRestoreRecoveryAfter.files.every(file => file.startsWith(`${snapshotRestoreProjection?.id || 'missing'}/`) || snapshotRestoreRecoveryBefore.files.includes(file)),
    `sourceBytes=${snapshotRestoreSourceBytesBefore.length} live=${snapshotRestoreLiveExtensionsBefore}`);
  const snapshotRestoreHistory = await req('GET', '/api/agent/history?kind=snapshot', SESSION_TOKEN);
  const snapshotRestoreHistoryRow = (snapshotRestoreHistory.json?.rows || [])
    .find(row => row.receiptId === snapshotRestoreProjection?.id);
  const snapshotRestoreHistoryRowText = snapshotRestoreHistoryRow === undefined
    ? ''
    : stableStringify(snapshotRestoreHistoryRow);
  const snapshotRestoreHistoryRecovery = snapshotRestoreAttempt.json?.recovery;
  ok('workspace_snapshot_restore_history_projects_receipt_and_recovery',
    snapshotRestoreHistory.status === 200
      && snapshotRestoreHistoryRow?.kind === 'snapshot'
      && snapshotRestoreHistoryRow?.workspaceId === WORKSPACE_ID
      && snapshotRestoreHistoryRow?.clientId === CLIENT_ID
      && snapshotRestoreHistoryRow?.receiptId === snapshotRestoreProjection?.id
      && snapshotRestoreHistoryRow?.receiptHash === snapshotRestoreProjection?.hash
      && snapshotRestoreHistoryRow?.receiptStatus === snapshotRestoreProjection?.status
      && snapshotRestoreHistoryRecovery !== undefined
      && snapshotRestoreHistoryRow?.recoveryId === snapshotRestoreHistoryRecovery.id
      && snapshotRestoreHistoryRow?.recoveryKind === snapshotRestoreHistoryRecovery.kind
      && snapshotRestoreHistoryRow?.recoveryExpectedHash === snapshotRestoreHistoryRecovery.expectedCurrentHash
      && snapshotRestoreHistoryRow?.recoveryExpectedSnapshotHash === snapshotRestoreHistoryRecovery.expectedCurrentSnapshotHash
      && snapshotRestoreHistoryRow?.recoveryExpiresAt === snapshotRestoreHistoryRecovery.expiresAt
      && snapshotRestoreForbiddenEvidence.every(needle => !snapshotRestoreHistoryRowText.includes(needle)),
    `status=${snapshotRestoreHistory.status} receipt=${snapshotRestoreHistoryRow?.receiptId || 'missing'}`);
  const snapshotRestoreReplayStateBefore = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const snapshotRestoreReplayReceiptFilesBefore = actionReceiptFiles();
  const snapshotRestoreReplayRecoveryBefore = snapshotRestoreRecoveryState();
  const snapshotRestoreReplaySourceBytesBefore = fs.readFileSync(snapshotRestorePath);
  const snapshotRestoreReplayLiveExtensionsBefore = regularTreeHash(liveExtensions);
  const snapshotRestoreReplay = await req(
    'POST',
    '/api/fs/restore-snapshot',
    SESSION_TOKEN,
    snapshotRestoreRequestBody,
    { operationId: snapshotRestoreOperationId },
  );
  const snapshotRestoreReplayStateAfter = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const snapshotRestoreReplayReceiptFilesAfter = actionReceiptFiles();
  const snapshotRestoreReplayRecoveryAfter = snapshotRestoreRecoveryState();
  const snapshotRestoreReplayMatchesState = response => Number.isSafeInteger(response?.json?.version)
    && response.json.version === snapshotRestoreReplayStateBefore.json?.version
    && response.json.workspaceId === snapshotRestoreReplayStateBefore.json?.workspaceId
    && stableStringify(response.json.workspace) === stableStringify(snapshotRestoreReplayStateBefore.json?.workspace)
    && response.json.workspaceHash === snapshotRestoreReplayStateBefore.json?.workspaceHash
    && response.json.snapshotHash === snapshotRestoreReplayStateBefore.json?.snapshotHash;
  ok('workspace_snapshot_restore_changed_exact_replay_is_stable',
    snapshotRestoreReplay.status === 200
      && snapshotRestoreReplay.json?.success === true
      && snapshotRestoreReplay.json?.status === 'SUCCESS'
      && snapshotRestoreReplay.json?.replayed === true
      && snapshotRestoreReplay.json?.applied === false
      && Object.keys(snapshotRestoreReplay.json?.receipt || {}).sort().join(',') === 'hash,id,status'
      && stableStringify(snapshotRestoreReplay.json?.receipt) === stableStringify(snapshotRestoreProjection)
      && stableStringify(snapshotRestoreReplay.json?.recovery) === stableStringify(snapshotRestoreHistoryRecovery)
      && snapshotRestoreReplayMatchesState(snapshotRestoreReplay)
      && snapshotRestoreReplayMatchesState(snapshotRestoreReplayStateAfter)
      && workspaceStateFingerprint(snapshotRestoreReplayStateAfter) === workspaceStateFingerprint(snapshotRestoreReplayStateBefore)
      && stableStringify(snapshotRestoreReplayReceiptFilesAfter) === stableStringify(snapshotRestoreReplayReceiptFilesBefore)
      && stableStringify(snapshotRestoreReplayRecoveryAfter) === stableStringify(snapshotRestoreReplayRecoveryBefore)
      && Buffer.compare(fs.readFileSync(snapshotRestorePath), snapshotRestoreReplaySourceBytesBefore) === 0
      && Buffer.compare(snapshotRestoreReplaySourceBytesBefore, snapshotRestoreSourceBytesBefore) === 0
      && regularTreeHash(liveExtensions) === snapshotRestoreReplayLiveExtensionsBefore
      && snapshotRestoreReplayLiveExtensionsBefore === snapshotRestoreLiveExtensionsBefore,
    `status=${snapshotRestoreReplay.status} replayed=${snapshotRestoreReplay.json?.replayed}`);
  const snapshotRestoreNoChangeName = 'snapshot_w3b1_restore_phase_a_no_change.json';
  const snapshotRestoreNoChangePath = path.join(safeWorkspace, snapshotRestoreModId, '.snapshots', snapshotRestoreNoChangeName);
  const snapshotRestoreNoChangeWorkspaceBefore = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const snapshotRestoreNoChangeEnvelope = {
    savedAt: '2026-08-06T12:34:57.000Z',
    name: 'W3B1 Phase A Snapshot Restore No Change',
    modId: snapshotRestoreModId,
    workspace: snapshotRestoreNoChangeWorkspaceBefore.json?.workspace,
  };
  fs.mkdirSync(path.dirname(snapshotRestoreNoChangePath), { recursive: true });
  fs.writeFileSync(snapshotRestoreNoChangePath, JSON.stringify(snapshotRestoreNoChangeEnvelope), 'utf8');
  const snapshotRestoreNoChangeSourceBytesBefore = fs.readFileSync(snapshotRestoreNoChangePath);
  const snapshotRestoreNoChangeLiveExtensionsBefore = regularTreeHash(liveExtensions);
  const snapshotRestoreNoChangeReceiptFilesBefore = actionReceiptFiles();
  const snapshotRestoreNoChangeRecoveryBefore = snapshotRestoreRecoveryState();
  const snapshotRestoreNoChangeOperationId = 'forge_op_w3b1_restore_phase_a_no_change';
  const snapshotRestoreNoChangeRequestBody = {
    modId: snapshotRestoreModId,
    snapshotName: snapshotRestoreNoChangeName,
    expectedHead: snapshotRestoreNoChangeWorkspaceBefore.json?.workspaceHash,
    expectedSnapshotHash: snapshotRestoreNoChangeWorkspaceBefore.json?.snapshotHash,
    expectedVersion: snapshotRestoreNoChangeWorkspaceBefore.json?.version,
  };
  const snapshotRestoreNoChangeAttempt = await req(
    'POST',
    '/api/fs/restore-snapshot',
    SESSION_TOKEN,
    snapshotRestoreNoChangeRequestBody,
    { operationId: snapshotRestoreNoChangeOperationId },
  );
  const snapshotRestoreNoChangeWorkspaceAfter = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const snapshotRestoreNoChangeProjection = snapshotRestoreNoChangeAttempt.json?.receipt;
  const snapshotRestoreNoChangeReceiptEvidence = reopenPersistedActionReceipt(snapshotRestoreNoChangeProjection);
  const snapshotRestoreNoChangeReceipt = snapshotRestoreNoChangeReceiptEvidence.ok
    ? snapshotRestoreNoChangeReceiptEvidence.record
    : undefined;
  const snapshotRestoreNoChangeRecoveryAfter = snapshotRestoreRecoveryState();
  const snapshotRestoreNoChangeNewReceiptFiles = actionReceiptFiles()
    .filter(file => !snapshotRestoreNoChangeReceiptFilesBefore.includes(file));
  const snapshotRestoreNoChangeBeforeHashes = workspaceReceiptHashes(snapshotRestoreNoChangeWorkspaceBefore.json?.workspace);
  const snapshotRestoreNoChangeAfterHashes = workspaceReceiptHashes(snapshotRestoreNoChangeWorkspaceAfter.json?.workspace);
  const snapshotRestoreNoChangeBeforeResources = snapshotRestoreNoChangeReceipt?.authority?.resources || [];
  const snapshotRestoreNoChangeAfterResourceList = snapshotRestoreNoChangeReceipt?.after?.resources || [];
  const snapshotRestoreNoChangeBeforeResourceMap = new Map(snapshotRestoreNoChangeBeforeResources.map(resource => [resource.role, resource]));
  const snapshotRestoreNoChangeAfterResources = new Map(snapshotRestoreNoChangeAfterResourceList.map(resource => [resource.role, resource]));
  const snapshotRestoreNoChangePairedResourcesAreCanonical = snapshotRestoreNoChangeBeforeResources.length === 2
    && snapshotRestoreNoChangeAfterResourceList.length === 2
    && snapshotRestoreNoChangeBeforeResourceMap.size === 2
    && snapshotRestoreNoChangeAfterResources.size === 2
    && ['workspace', 'snapshot'].every(role => {
      const relativePath = role === 'workspace' ? `${WORKSPACE_ID}/content` : `${WORKSPACE_ID}/snapshot`;
      const before = snapshotRestoreNoChangeBeforeResourceMap.get(role);
      const after = snapshotRestoreNoChangeAfterResources.get(role);
      return before?.root === 'workspace'
        && before?.relativePath === relativePath
        && before?.beforeHash === snapshotRestoreNoChangeBeforeHashes[role]
        && after?.root === 'workspace'
        && after?.relativePath === relativePath
        && after?.hash === snapshotRestoreNoChangeAfterHashes[role]
        && after?.hash === before?.beforeHash;
    });
  const snapshotRestoreNoChangeMatchesState = response => Number.isSafeInteger(response?.json?.version)
    && response.json.version === snapshotRestoreNoChangeWorkspaceBefore.json?.version
    && response.json.workspaceId === snapshotRestoreNoChangeWorkspaceBefore.json?.workspaceId
    && stableStringify(response.json.workspace) === stableStringify(snapshotRestoreNoChangeWorkspaceBefore.json?.workspace)
    && response.json.workspaceHash === snapshotRestoreNoChangeWorkspaceBefore.json?.workspaceHash
    && response.json.snapshotHash === snapshotRestoreNoChangeWorkspaceBefore.json?.snapshotHash;
  ok('workspace_snapshot_restore_no_change_does_not_advance_state',
    snapshotRestoreNoChangeAttempt.status === 200
      && snapshotRestoreNoChangeAttempt.json?.success === true
      && snapshotRestoreNoChangeAttempt.json?.status === 'SUCCESS'
      && snapshotRestoreNoChangeAttempt.json?.applied === false
      && snapshotRestoreNoChangeAttempt.json?.replayed === false
      && !Object.hasOwn(snapshotRestoreNoChangeAttempt.json || {}, 'recovery')
      && snapshotRestoreNoChangeMatchesState(snapshotRestoreNoChangeAttempt)
      && snapshotRestoreNoChangeMatchesState(snapshotRestoreNoChangeWorkspaceAfter)
      && workspaceStateFingerprint(snapshotRestoreNoChangeWorkspaceAfter) === workspaceStateFingerprint(snapshotRestoreNoChangeWorkspaceBefore)
      && snapshotRestoreNoChangeNewReceiptFiles.length === 1
      && snapshotRestoreNoChangeNewReceiptFiles[0] === `${snapshotRestoreNoChangeProjection?.id}.json`
      && stableStringify(snapshotRestoreNoChangeRecoveryAfter) === stableStringify(snapshotRestoreNoChangeRecoveryBefore)
      && Buffer.compare(fs.readFileSync(snapshotRestoreNoChangePath), snapshotRestoreNoChangeSourceBytesBefore) === 0
      && Buffer.compare(fs.readFileSync(snapshotRestorePath), snapshotRestoreSourceBytesBefore) === 0
      && regularTreeHash(liveExtensions) === snapshotRestoreNoChangeLiveExtensionsBefore
      && snapshotRestoreNoChangeLiveExtensionsBefore === snapshotRestoreLiveExtensionsBefore,
    `status=${snapshotRestoreNoChangeAttempt.status} applied=${snapshotRestoreNoChangeAttempt.json?.applied}`);
  ok('workspace_snapshot_restore_no_change_receipt_is_canonical',
    snapshotRestoreNoChangeProjection !== undefined
      && Object.keys(snapshotRestoreNoChangeProjection).sort().join(',') === 'hash,id,status'
      && snapshotRestoreNoChangeProjection.status === 'committed'
      && snapshotRestoreNoChangeReceiptEvidence.ok
      && snapshotRestoreNoChangeReceiptEvidence.canonical === true
      && snapshotRestoreNoChangeReceiptEvidence.computedHash === snapshotRestoreNoChangeReceipt?.hash
      && snapshotRestoreNoChangeReceiptEvidence.projectionMatches === true
      && snapshotRestoreNoChangeReceipt?.schema === 'forge.action-receipt.v1'
      && snapshotRestoreNoChangeReceipt?.status === 'committed'
      && snapshotRestoreNoChangeReceipt?.actor?.kind === 'human'
      && snapshotRestoreNoChangeReceipt?.actor?.id === 'studio'
      && snapshotRestoreNoChangeReceipt?.client?.channel === 'studio'
      && snapshotRestoreNoChangeReceipt?.client?.id === CLIENT_ID
      && snapshotRestoreNoChangeReceipt?.client?.version === '2026-07-30.agent.v4'
      && snapshotRestoreNoChangeReceipt?.capability?.legacyRoute === '/api/fs/restore-snapshot'
      && snapshotRestoreNoChangeReceipt?.capability?.method === 'POST'
      && snapshotRestoreNoChangeReceipt?.capability?.reviewed === true
      && typeof snapshotRestoreNoChangeReceipt?.capability?.reviewRef === 'string'
      && stableStringify(snapshotRestoreNoChangeReceipt?.metadata) === stableStringify({
        operation: 'restore',
        route: 'POST /api/fs/restore-snapshot',
        mode: 'restore',
      })
      && snapshotRestoreNoChangeReceipt?.authority?.scope === 'workspace'
      && snapshotRestoreNoChangeReceipt?.authority?.workspaceId === WORKSPACE_ID
      && snapshotRestoreNoChangeReceipt?.authority?.operationId === snapshotRestoreNoChangeOperationId
      && snapshotRestoreNoChangeReceipt?.authority?.requestScope === `workspace-${WORKSPACE_ID}`
      && snapshotRestoreNoChangePairedResourcesAreCanonical
      && snapshotRestoreNoChangeReceipt?.after?.outcome === 'no_change'
      && snapshotRestoreNoChangeReceipt?.effects?.declared?.length === 1
      && snapshotRestoreNoChangeReceipt?.effects?.declared?.[0]?.id === 'workspace-write'
      && snapshotRestoreNoChangeReceipt?.effects?.declared?.[0]?.operation === 'restore'
      && snapshotRestoreNoChangeReceipt?.effects?.declared?.[0]?.reversible === false
      && snapshotRestoreNoChangeReceipt?.rollback?.required === false
      && snapshotRestoreNoChangeReceipt?.rollback?.mode === 'none'
      && snapshotRestoreNoChangeReceipt?.rollback?.reference === undefined,
    `receipt=${snapshotRestoreNoChangeProjection?.status} outcome=${snapshotRestoreNoChangeReceipt?.after?.outcome}`);
  const snapshotRestoreNoChangeReplayStateBefore = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const snapshotRestoreNoChangeReplayReceiptFilesBefore = actionReceiptFiles();
  const snapshotRestoreNoChangeReplayRecoveryBefore = snapshotRestoreRecoveryState();
  const snapshotRestoreNoChangeReplaySourceBytesBefore = fs.readFileSync(snapshotRestoreNoChangePath);
  const snapshotRestoreNoChangeReplayLiveExtensionsBefore = regularTreeHash(liveExtensions);
  const snapshotRestoreNoChangeReplay = await req(
    'POST',
    '/api/fs/restore-snapshot',
    SESSION_TOKEN,
    snapshotRestoreNoChangeRequestBody,
    { operationId: snapshotRestoreNoChangeOperationId },
  );
  const snapshotRestoreNoChangeReplayStateAfter = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const snapshotRestoreNoChangeReplayReceiptFilesAfter = actionReceiptFiles();
  const snapshotRestoreNoChangeReplayRecoveryAfter = snapshotRestoreRecoveryState();
  const snapshotRestoreNoChangeReplayMatchesState = response => Number.isSafeInteger(response?.json?.version)
    && response.json.version === snapshotRestoreNoChangeReplayStateBefore.json?.version
    && response.json.workspaceId === snapshotRestoreNoChangeReplayStateBefore.json?.workspaceId
    && stableStringify(response.json.workspace) === stableStringify(snapshotRestoreNoChangeReplayStateBefore.json?.workspace)
    && response.json.workspaceHash === snapshotRestoreNoChangeReplayStateBefore.json?.workspaceHash
    && response.json.snapshotHash === snapshotRestoreNoChangeReplayStateBefore.json?.snapshotHash;
  ok('workspace_snapshot_restore_no_change_exact_replay_is_stable',
    snapshotRestoreNoChangeReplay.status === 200
      && snapshotRestoreNoChangeReplay.json?.success === true
      && snapshotRestoreNoChangeReplay.json?.status === 'SUCCESS'
      && snapshotRestoreNoChangeReplay.json?.replayed === true
      && snapshotRestoreNoChangeReplay.json?.applied === false
      && Object.keys(snapshotRestoreNoChangeReplay.json?.receipt || {}).sort().join(',') === 'hash,id,status'
      && stableStringify(snapshotRestoreNoChangeReplay.json?.receipt) === stableStringify(snapshotRestoreNoChangeProjection)
      && !Object.hasOwn(snapshotRestoreNoChangeReplay.json || {}, 'recovery')
      && snapshotRestoreNoChangeReplayMatchesState(snapshotRestoreNoChangeReplay)
      && snapshotRestoreNoChangeReplayMatchesState(snapshotRestoreNoChangeReplayStateAfter)
      && workspaceStateFingerprint(snapshotRestoreNoChangeReplayStateAfter) === workspaceStateFingerprint(snapshotRestoreNoChangeReplayStateBefore)
      && stableStringify(snapshotRestoreNoChangeReplayReceiptFilesAfter) === stableStringify(snapshotRestoreNoChangeReplayReceiptFilesBefore)
      && stableStringify(snapshotRestoreNoChangeReplayRecoveryAfter) === stableStringify(snapshotRestoreNoChangeReplayRecoveryBefore)
      && Buffer.compare(fs.readFileSync(snapshotRestoreNoChangePath), snapshotRestoreNoChangeReplaySourceBytesBefore) === 0
      && Buffer.compare(snapshotRestoreNoChangeReplaySourceBytesBefore, snapshotRestoreNoChangeSourceBytesBefore) === 0
      && Buffer.compare(fs.readFileSync(snapshotRestorePath), snapshotRestoreSourceBytesBefore) === 0
      && regularTreeHash(liveExtensions) === snapshotRestoreNoChangeReplayLiveExtensionsBefore
      && snapshotRestoreNoChangeReplayLiveExtensionsBefore === snapshotRestoreLiveExtensionsBefore,
    `status=${snapshotRestoreNoChangeReplay.status} replayed=${snapshotRestoreNoChangeReplay.json?.replayed}`);
  const snapshotRestoreIsolationFingerprint = async () => {
    const currentWorkspace = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
    const changedSourceBytes = fs.readFileSync(snapshotRestorePath);
    const noChangeSourceBytes = fs.readFileSync(snapshotRestoreNoChangePath);
    return {
      workspace: workspaceStateFingerprint(currentWorkspace),
      receipts: actionReceiptFiles(),
      recoveries: snapshotRestoreRecoveryState(),
      sources: {
        changed: {
          bytes: changedSourceBytes.toString('base64'),
          hash: crypto.createHash('sha256').update(changedSourceBytes).digest('hex'),
        },
        noChange: {
          bytes: noChangeSourceBytes.toString('base64'),
          hash: crypto.createHash('sha256').update(noChangeSourceBytes).digest('hex'),
        },
      },
      liveExtensions: regularTreeHash(liveExtensions),
    };
  };
  const snapshotRestoreIsolationForbiddenEvidence = [
    ...snapshotRestoreForbiddenEvidence,
    snapshotRestoreNoChangePath,
    snapshotRestoreNoChangePath.replaceAll('\\', '/'),
    snapshotRestoreNoChangeSourceBytesBefore.toString('utf8'),
    snapshotRestoreNoChangeSourceBytesBefore.toString('base64'),
  ].filter(Boolean);
  const snapshotRestoreMissingOperationBefore = await snapshotRestoreIsolationFingerprint();
  const snapshotRestoreMissingOperation = await req(
    'POST',
    '/api/fs/restore-snapshot',
    SESSION_TOKEN,
    snapshotRestoreRequestBody,
    { operationId: null },
  );
  const snapshotRestoreMissingOperationAfter = await snapshotRestoreIsolationFingerprint();
  const snapshotRestoreMissingOperationEvidence = `${snapshotRestoreMissingOperation.raw || ''}\n${stableStringify(snapshotRestoreMissingOperation.json)}`;
  ok('workspace_snapshot_restore_missing_operation_id_is_rejected_without_mutation',
    snapshotRestoreMissingOperation.status === 400
      && snapshotRestoreMissingOperation.json?.success === false
      && snapshotRestoreMissingOperation.json?.status === 'FAILED'
      && snapshotRestoreMissingOperation.json?.code === 'ACTION_RECEIPT_OPERATION_ID_INVALID'
      && snapshotRestoreMissingOperation.json?.error === 'Workspace snapshot restore failed.'
      && stableStringify(snapshotRestoreMissingOperationAfter) === stableStringify(snapshotRestoreMissingOperationBefore)
      && snapshotRestoreIsolationForbiddenEvidence.every(needle => !snapshotRestoreMissingOperationEvidence.includes(needle)),
    `status=${snapshotRestoreMissingOperation.status} code=${snapshotRestoreMissingOperation.json?.code}`);
  const snapshotRestoreMalformedOperationBefore = await snapshotRestoreIsolationFingerprint();
  const snapshotRestoreMalformedOperation = await req(
    'POST',
    '/api/fs/restore-snapshot',
    SESSION_TOKEN,
    snapshotRestoreRequestBody,
    { operationId: 'bad operation id' },
  );
  const snapshotRestoreMalformedOperationAfter = await snapshotRestoreIsolationFingerprint();
  const snapshotRestoreMalformedOperationEvidence = `${snapshotRestoreMalformedOperation.raw || ''}\n${stableStringify(snapshotRestoreMalformedOperation.json)}`;
  ok('workspace_snapshot_restore_malformed_operation_id_is_rejected_without_mutation',
    snapshotRestoreMalformedOperation.status === 400
      && snapshotRestoreMalformedOperation.json?.success === false
      && snapshotRestoreMalformedOperation.json?.status === 'FAILED'
      && snapshotRestoreMalformedOperation.json?.code === 'ACTION_RECEIPT_OPERATION_ID_INVALID'
      && snapshotRestoreMalformedOperation.json?.error === 'Workspace snapshot restore failed.'
      && stableStringify(snapshotRestoreMalformedOperationAfter) === stableStringify(snapshotRestoreMalformedOperationBefore)
      && snapshotRestoreIsolationForbiddenEvidence.every(needle => !snapshotRestoreMalformedOperationEvidence.includes(needle)),
    `status=${snapshotRestoreMalformedOperation.status} code=${snapshotRestoreMalformedOperation.json?.code}`);
  const snapshotRestoreSchema = await req('GET', '/api/agent/schema', null);
  const snapshotRestoreSchemaRoute = (snapshotRestoreSchema.json?.endpoints || [])
    .find(route => route.method === 'POST' && route.path === '/api/fs/restore-snapshot');
  ok('workspace_snapshot_restore_schema_documents_operation_and_cas_contract',
    snapshotRestoreSchema.status === 200
      && snapshotRestoreSchemaRoute?.method === 'POST'
      && snapshotRestoreSchemaRoute?.path === '/api/fs/restore-snapshot'
      && typeof snapshotRestoreSchemaRoute?.headers?.['x-forge-operation-id'] === 'string'
      && /\brequired\b/i.test(snapshotRestoreSchemaRoute.headers['x-forge-operation-id'])
      && typeof snapshotRestoreSchemaRoute?.body?.expectedHead === 'string'
      && typeof snapshotRestoreSchemaRoute?.body?.expectedSnapshotHash === 'string'
      && typeof snapshotRestoreSchemaRoute?.body?.expectedVersion === 'string'
      && /\brequired\b/i.test(snapshotRestoreSchemaRoute.body.expectedHead)
      && /\brequired\b/i.test(snapshotRestoreSchemaRoute.body.expectedSnapshotHash)
      && /\boptional\b/i.test(snapshotRestoreSchemaRoute.body.expectedVersion),
    `status=${snapshotRestoreSchema.status} route=${snapshotRestoreSchemaRoute?.path || 'missing'}`);
  const snapshotRestoreDuplicateChangedMarker = 'W3B1_RESTORE_CHANGED_RAW_REDACTION_MARKER';
  const snapshotRestoreDuplicateEnvelope = {
    savedAt: '2026-08-06T12:34:58.000Z',
    name: 'W3B1 Phase A Changed Source',
    modId: snapshotRestoreModId,
    workspace: {
      ...snapshotRestoreTarget,
      id: 'snapshot_restore_phase_a_duplicate_target',
      snapshotRestoreRedactionMarker: snapshotRestoreDuplicateChangedMarker,
    },
  };
  const snapshotRestoreDuplicateSourceBytes = Buffer.from(JSON.stringify(snapshotRestoreDuplicateEnvelope), 'utf8');
  const snapshotRestoreDuplicateOriginalSourceBytes = fs.readFileSync(snapshotRestorePath);
  const snapshotRestoreDuplicateBefore = await snapshotRestoreIsolationFingerprint();
  let snapshotRestoreDuplicateAttempt;
  try {
    fs.writeFileSync(snapshotRestorePath, snapshotRestoreDuplicateSourceBytes);
    snapshotRestoreDuplicateAttempt = await req(
      'POST',
      '/api/fs/restore-snapshot',
      SESSION_TOKEN,
      snapshotRestoreRequestBody,
      { operationId: snapshotRestoreOperationId },
    );
  } finally {
    fs.writeFileSync(snapshotRestorePath, snapshotRestoreDuplicateOriginalSourceBytes);
  }
  const snapshotRestoreDuplicateAfter = await snapshotRestoreIsolationFingerprint();
  const snapshotRestoreDuplicateEvidence = `${snapshotRestoreDuplicateAttempt?.raw || ''}\n${stableStringify(snapshotRestoreDuplicateAttempt?.json)}`;
  const snapshotRestoreDuplicateForbiddenEvidence = [
    ...snapshotRestoreIsolationForbiddenEvidence,
    snapshotRestoreDuplicateChangedMarker,
    snapshotRestoreDuplicateSourceBytes.toString('utf8'),
    snapshotRestoreDuplicateSourceBytes.toString('base64'),
  ].filter(Boolean);
  ok('workspace_snapshot_restore_changed_source_duplicate_operation_is_rejected_without_mutation',
    snapshotRestoreDuplicateAttempt?.status === 409
      && snapshotRestoreDuplicateAttempt.json?.success === false
      && snapshotRestoreDuplicateAttempt.json?.status === 'FAILED'
      && snapshotRestoreDuplicateAttempt.json?.code === 'ACTION_RECEIPT_DUPLICATE_CONFLICT'
      && snapshotRestoreDuplicateAttempt.json?.replayed === false
      && snapshotRestoreDuplicateAttempt.json?.error === 'Workspace snapshot restore failed.'
      && !Object.hasOwn(snapshotRestoreDuplicateAttempt.json || {}, 'receipt')
      && !Object.hasOwn(snapshotRestoreDuplicateAttempt.json || {}, 'recovery')
      && stableStringify(snapshotRestoreDuplicateAfter) === stableStringify(snapshotRestoreDuplicateBefore)
      && Buffer.compare(fs.readFileSync(snapshotRestorePath), snapshotRestoreDuplicateOriginalSourceBytes) === 0
      && snapshotRestoreDuplicateForbiddenEvidence.every(needle => !snapshotRestoreDuplicateEvidence.includes(needle)),
    `status=${snapshotRestoreDuplicateAttempt?.status} code=${snapshotRestoreDuplicateAttempt?.json?.code}`);
  const snapshotRestoreStaleHeadCurrent = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const snapshotRestoreStaleHeadValue = snapshotRestoreStaleHeadCurrent.json?.workspaceHash === '0000000000000000'
    ? '1111111111111111'
    : '0000000000000000';
  const snapshotRestoreStaleHeadRequestBody = {
    modId: snapshotRestoreModId,
    snapshotName: snapshotRestoreNoChangeName,
    expectedHead: snapshotRestoreStaleHeadValue,
    expectedSnapshotHash: snapshotRestoreStaleHeadCurrent.json?.snapshotHash,
    expectedVersion: snapshotRestoreStaleHeadCurrent.json?.version,
  };
  const snapshotRestoreIsolationWithoutReceipts = fingerprint => stableStringify({
    workspace: fingerprint.workspace,
    recoveries: fingerprint.recoveries,
    sources: fingerprint.sources,
    liveExtensions: fingerprint.liveExtensions,
  });
  const snapshotRestoreStaleHeadBefore = await snapshotRestoreIsolationFingerprint();
  const snapshotRestoreStaleHeadAttempt = await req(
    'POST',
    '/api/fs/restore-snapshot',
    SESSION_TOKEN,
    snapshotRestoreStaleHeadRequestBody,
    { operationId: 'forge_op_w3b1_restore_phase_a_stale_head' },
  );
  const snapshotRestoreStaleHeadAfter = await snapshotRestoreIsolationFingerprint();
  const snapshotRestoreStaleHeadProjection = snapshotRestoreStaleHeadAttempt.json?.receipt;
  const snapshotRestoreStaleHeadReceiptEvidence = reopenPersistedActionReceipt(snapshotRestoreStaleHeadProjection);
  const snapshotRestoreStaleHeadReceipt = snapshotRestoreStaleHeadReceiptEvidence.ok
    ? snapshotRestoreStaleHeadReceiptEvidence.record
    : undefined;
  const snapshotRestoreStaleHeadNewReceiptFiles = snapshotRestoreStaleHeadAfter.receipts
    .filter(file => !snapshotRestoreStaleHeadBefore.receipts.includes(file));
  const snapshotRestoreStaleHeadEvidence = `${snapshotRestoreStaleHeadAttempt.raw || ''}\n${stableStringify(snapshotRestoreStaleHeadAttempt.json)}\n${snapshotRestoreStaleHeadReceiptEvidence.raw || ''}`;
  ok('workspace_snapshot_restore_stale_head_is_rejected_without_mutation',
    snapshotRestoreStaleHeadAttempt.status === 409
      && snapshotRestoreStaleHeadAttempt.json?.success === false
      && snapshotRestoreStaleHeadAttempt.json?.status === 'FAILED'
      && snapshotRestoreStaleHeadAttempt.json?.code === 'WORKSPACE_SNAPSHOT_EXPECTED_HEAD_STALE'
      && snapshotRestoreStaleHeadAttempt.json?.replayed === false
      && snapshotRestoreStaleHeadAttempt.json?.error === 'Workspace snapshot restore failed.'
      && Object.keys(snapshotRestoreStaleHeadProjection || {}).sort().join(',') === 'hash,id,status'
      && snapshotRestoreStaleHeadProjection?.status === 'failed'
      && snapshotRestoreStaleHeadReceiptEvidence.ok
      && snapshotRestoreStaleHeadReceiptEvidence.canonical === true
      && snapshotRestoreStaleHeadReceiptEvidence.computedHash === snapshotRestoreStaleHeadReceipt?.hash
      && snapshotRestoreStaleHeadReceiptEvidence.projectionMatches === true
      && snapshotRestoreStaleHeadReceipt?.schema === 'forge.action-receipt.v1'
      && snapshotRestoreStaleHeadReceipt?.status === 'failed'
      && snapshotRestoreStaleHeadReceipt?.validation?.status === 'failed'
      && snapshotRestoreStaleHeadReceipt?.actor?.kind === 'human'
      && snapshotRestoreStaleHeadReceipt?.actor?.id === 'studio'
      && snapshotRestoreStaleHeadReceipt?.client?.channel === 'studio'
      && snapshotRestoreStaleHeadReceipt?.client?.id === CLIENT_ID
      && snapshotRestoreStaleHeadReceipt?.client?.version === '2026-07-30.agent.v4'
      && snapshotRestoreStaleHeadReceipt?.capability?.legacyRoute === '/api/fs/restore-snapshot'
      && snapshotRestoreStaleHeadReceipt?.capability?.method === 'POST'
      && snapshotRestoreStaleHeadReceipt?.metadata?.operation === 'restore'
      && snapshotRestoreStaleHeadReceipt?.metadata?.route === 'POST /api/fs/restore-snapshot'
      && snapshotRestoreStaleHeadReceipt?.metadata?.mode === 'restore'
      && snapshotRestoreStaleHeadReceipt?.authority?.scope === 'workspace'
      && snapshotRestoreStaleHeadReceipt?.authority?.workspaceId === WORKSPACE_ID
      && snapshotRestoreStaleHeadReceipt?.authority?.operationId === 'forge_op_w3b1_restore_phase_a_stale_head'
      && snapshotRestoreStaleHeadReceipt?.authority?.requestScope === `workspace-${WORKSPACE_ID}`
      && snapshotRestoreStaleHeadNewReceiptFiles.length === 1
      && snapshotRestoreStaleHeadNewReceiptFiles[0] === `${snapshotRestoreStaleHeadProjection?.id}.json`
      && !Object.hasOwn(snapshotRestoreStaleHeadAttempt.json || {}, 'recovery')
      && stableStringify(snapshotRestoreStaleHeadAfter.recoveries) === stableStringify(snapshotRestoreStaleHeadBefore.recoveries)
      && snapshotRestoreIsolationWithoutReceipts(snapshotRestoreStaleHeadAfter) === snapshotRestoreIsolationWithoutReceipts(snapshotRestoreStaleHeadBefore)
      && snapshotRestoreIsolationForbiddenEvidence.every(needle => !snapshotRestoreStaleHeadEvidence.includes(needle)),
    `status=${snapshotRestoreStaleHeadAttempt.status} code=${snapshotRestoreStaleHeadAttempt.json?.code} receipt=${snapshotRestoreStaleHeadProjection?.status}`);
  const snapshotRestoreStaleSnapshotCurrent = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const snapshotRestoreStaleSnapshotValue = snapshotRestoreStaleSnapshotCurrent.json?.snapshotHash === '0000000000000000'
    ? '1111111111111111'
    : '0000000000000000';
  const snapshotRestoreStaleSnapshotRequestBody = {
    modId: snapshotRestoreModId,
    snapshotName: snapshotRestoreNoChangeName,
    expectedHead: snapshotRestoreStaleSnapshotCurrent.json?.workspaceHash,
    expectedSnapshotHash: snapshotRestoreStaleSnapshotValue,
    expectedVersion: snapshotRestoreStaleSnapshotCurrent.json?.version,
  };
  const snapshotRestoreStaleSnapshotBefore = await snapshotRestoreIsolationFingerprint();
  const snapshotRestoreStaleSnapshotAttempt = await req(
    'POST',
    '/api/fs/restore-snapshot',
    SESSION_TOKEN,
    snapshotRestoreStaleSnapshotRequestBody,
    { operationId: 'forge_op_w3b1_restore_phase_a_stale_snapshot' },
  );
  const snapshotRestoreStaleSnapshotAfter = await snapshotRestoreIsolationFingerprint();
  const snapshotRestoreStaleSnapshotProjection = snapshotRestoreStaleSnapshotAttempt.json?.receipt;
  const snapshotRestoreStaleSnapshotReceiptEvidence = reopenPersistedActionReceipt(snapshotRestoreStaleSnapshotProjection);
  const snapshotRestoreStaleSnapshotReceipt = snapshotRestoreStaleSnapshotReceiptEvidence.ok
    ? snapshotRestoreStaleSnapshotReceiptEvidence.record
    : undefined;
  const snapshotRestoreStaleSnapshotNewReceiptFiles = snapshotRestoreStaleSnapshotAfter.receipts
    .filter(file => !snapshotRestoreStaleSnapshotBefore.receipts.includes(file));
  const snapshotRestoreStaleSnapshotEvidence = `${snapshotRestoreStaleSnapshotAttempt.raw || ''}\n${stableStringify(snapshotRestoreStaleSnapshotAttempt.json)}\n${snapshotRestoreStaleSnapshotReceiptEvidence.raw || ''}`;
  ok('workspace_snapshot_restore_stale_snapshot_is_rejected_without_mutation',
    snapshotRestoreStaleSnapshotAttempt.status === 409
      && snapshotRestoreStaleSnapshotAttempt.json?.success === false
      && snapshotRestoreStaleSnapshotAttempt.json?.status === 'FAILED'
      && snapshotRestoreStaleSnapshotAttempt.json?.code === 'WORKSPACE_SNAPSHOT_EXPECTED_SNAPSHOT_HASH_STALE'
      && snapshotRestoreStaleSnapshotAttempt.json?.replayed === false
      && snapshotRestoreStaleSnapshotAttempt.json?.error === 'Workspace snapshot restore failed.'
      && Object.keys(snapshotRestoreStaleSnapshotProjection || {}).sort().join(',') === 'hash,id,status'
      && snapshotRestoreStaleSnapshotProjection?.status === 'failed'
      && snapshotRestoreStaleSnapshotReceiptEvidence.ok
      && snapshotRestoreStaleSnapshotReceiptEvidence.canonical === true
      && snapshotRestoreStaleSnapshotReceiptEvidence.computedHash === snapshotRestoreStaleSnapshotReceipt?.hash
      && snapshotRestoreStaleSnapshotReceiptEvidence.projectionMatches === true
      && snapshotRestoreStaleSnapshotReceipt?.schema === 'forge.action-receipt.v1'
      && snapshotRestoreStaleSnapshotReceipt?.status === 'failed'
      && snapshotRestoreStaleSnapshotReceipt?.validation?.status === 'failed'
      && snapshotRestoreStaleSnapshotReceipt?.actor?.kind === 'human'
      && snapshotRestoreStaleSnapshotReceipt?.actor?.id === 'studio'
      && snapshotRestoreStaleSnapshotReceipt?.client?.channel === 'studio'
      && snapshotRestoreStaleSnapshotReceipt?.client?.id === CLIENT_ID
      && snapshotRestoreStaleSnapshotReceipt?.client?.version === '2026-07-30.agent.v4'
      && snapshotRestoreStaleSnapshotReceipt?.capability?.legacyRoute === '/api/fs/restore-snapshot'
      && snapshotRestoreStaleSnapshotReceipt?.capability?.method === 'POST'
      && snapshotRestoreStaleSnapshotReceipt?.metadata?.operation === 'restore'
      && snapshotRestoreStaleSnapshotReceipt?.metadata?.route === 'POST /api/fs/restore-snapshot'
      && snapshotRestoreStaleSnapshotReceipt?.metadata?.mode === 'restore'
      && snapshotRestoreStaleSnapshotReceipt?.authority?.scope === 'workspace'
      && snapshotRestoreStaleSnapshotReceipt?.authority?.workspaceId === WORKSPACE_ID
      && snapshotRestoreStaleSnapshotReceipt?.authority?.operationId === 'forge_op_w3b1_restore_phase_a_stale_snapshot'
      && snapshotRestoreStaleSnapshotReceipt?.authority?.requestScope === `workspace-${WORKSPACE_ID}`
      && snapshotRestoreStaleSnapshotNewReceiptFiles.length === 1
      && snapshotRestoreStaleSnapshotNewReceiptFiles[0] === `${snapshotRestoreStaleSnapshotProjection?.id}.json`
      && snapshotRestoreStaleHeadProjection?.id !== snapshotRestoreStaleSnapshotProjection?.id
      && !Object.hasOwn(snapshotRestoreStaleSnapshotAttempt.json || {}, 'recovery')
      && stableStringify(snapshotRestoreStaleSnapshotAfter.recoveries) === stableStringify(snapshotRestoreStaleSnapshotBefore.recoveries)
      && snapshotRestoreIsolationWithoutReceipts(snapshotRestoreStaleSnapshotAfter) === snapshotRestoreIsolationWithoutReceipts(snapshotRestoreStaleSnapshotBefore)
      && snapshotRestoreIsolationForbiddenEvidence.every(needle => !snapshotRestoreStaleSnapshotEvidence.includes(needle)),
    `status=${snapshotRestoreStaleSnapshotAttempt.status} code=${snapshotRestoreStaleSnapshotAttempt.json?.code} receipt=${snapshotRestoreStaleSnapshotProjection?.status}`);
  const snapshotRestoreMissingSnapshotName = 'snapshot_w3b1_restore_phase_a_missing.json';
  const snapshotRestoreMissingSnapshotCurrent = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const snapshotRestoreMissingSnapshotRequestBody = {
    modId: snapshotRestoreModId,
    snapshotName: snapshotRestoreMissingSnapshotName,
    expectedHead: snapshotRestoreMissingSnapshotCurrent.json?.workspaceHash,
    expectedSnapshotHash: snapshotRestoreMissingSnapshotCurrent.json?.snapshotHash,
    expectedVersion: snapshotRestoreMissingSnapshotCurrent.json?.version,
  };
  const snapshotRestoreMissingSnapshotPath = path.join(safeWorkspace, snapshotRestoreModId, '.snapshots', snapshotRestoreMissingSnapshotName);
  const snapshotRestoreMissingSnapshotBefore = await snapshotRestoreIsolationFingerprint();
  const snapshotRestoreMissingSnapshotAttempt = await req(
    'POST',
    '/api/fs/restore-snapshot',
    SESSION_TOKEN,
    snapshotRestoreMissingSnapshotRequestBody,
    { operationId: 'forge_op_w3b1_restore_phase_a_missing_snapshot' },
  );
  const snapshotRestoreMissingSnapshotAfter = await snapshotRestoreIsolationFingerprint();
  const snapshotRestoreMissingSnapshotEvidence = `${snapshotRestoreMissingSnapshotAttempt.raw || ''}\n${stableStringify(snapshotRestoreMissingSnapshotAttempt.json)}`;
  const snapshotRestoreMissingSnapshotForbiddenEvidence = [
    ...snapshotRestoreIsolationForbiddenEvidence,
    snapshotRestoreMissingSnapshotPath,
    snapshotRestoreMissingSnapshotPath.replaceAll('\\', '/'),
  ].filter(Boolean);
  ok('workspace_snapshot_restore_missing_snapshot_is_rejected_without_mutation',
    snapshotRestoreMissingSnapshotAttempt.status === 404
      && snapshotRestoreMissingSnapshotAttempt.json?.success === false
      && snapshotRestoreMissingSnapshotAttempt.json?.status === 'FAILED'
      && snapshotRestoreMissingSnapshotAttempt.json?.code === 'WORKSPACE_SNAPSHOT_NOT_FOUND'
      && snapshotRestoreMissingSnapshotAttempt.json?.replayed === false
      && snapshotRestoreMissingSnapshotAttempt.json?.error === 'Workspace snapshot restore failed.'
      && !Object.hasOwn(snapshotRestoreMissingSnapshotAttempt.json || {}, 'receipt')
      && !Object.hasOwn(snapshotRestoreMissingSnapshotAttempt.json || {}, 'recovery')
      && stableStringify(snapshotRestoreMissingSnapshotAfter) === stableStringify(snapshotRestoreMissingSnapshotBefore)
      && !fs.existsSync(snapshotRestoreMissingSnapshotPath)
      && snapshotRestoreMissingSnapshotForbiddenEvidence.every(needle => !snapshotRestoreMissingSnapshotEvidence.includes(needle)),
    `status=${snapshotRestoreMissingSnapshotAttempt.status} code=${snapshotRestoreMissingSnapshotAttempt.json?.code}`);
  const snapshotRestoreMalformedJsonName = 'snapshot_w3b1_restore_phase_a_malformed_json.json';
  const snapshotRestoreMalformedJsonPath = path.join(safeWorkspace, snapshotRestoreModId, '.snapshots', snapshotRestoreMalformedJsonName);
  const snapshotRestoreMalformedJsonMarker = 'W3B1_RESTORE_MALFORMED_JSON_RAW_MARKER';
  const snapshotRestoreMalformedJsonBytes = Buffer.from(`{"rawMarker":"${snapshotRestoreMalformedJsonMarker}",`, 'utf8');
  const snapshotRestoreMalformedJsonCurrent = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const snapshotRestoreMalformedJsonRequestBody = {
    modId: snapshotRestoreModId,
    snapshotName: snapshotRestoreMalformedJsonName,
    expectedHead: snapshotRestoreMalformedJsonCurrent.json?.workspaceHash,
    expectedSnapshotHash: snapshotRestoreMalformedJsonCurrent.json?.snapshotHash,
    expectedVersion: snapshotRestoreMalformedJsonCurrent.json?.version,
  };
  let snapshotRestoreMalformedJsonBefore;
  let snapshotRestoreMalformedJsonAttempt;
  try {
    fs.writeFileSync(snapshotRestoreMalformedJsonPath, snapshotRestoreMalformedJsonBytes);
    snapshotRestoreMalformedJsonBefore = await snapshotRestoreIsolationFingerprint();
    snapshotRestoreMalformedJsonAttempt = await req(
      'POST',
      '/api/fs/restore-snapshot',
      SESSION_TOKEN,
      snapshotRestoreMalformedJsonRequestBody,
      { operationId: 'forge_op_w3b1_restore_phase_a_malformed_json' },
    );
  } finally {
    fs.rmSync(snapshotRestoreMalformedJsonPath, { force: true });
  }
  const snapshotRestoreMalformedJsonAfter = await snapshotRestoreIsolationFingerprint();
  const snapshotRestoreMalformedJsonEvidence = `${snapshotRestoreMalformedJsonAttempt?.raw || ''}\n${stableStringify(snapshotRestoreMalformedJsonAttempt?.json)}`;
  const snapshotRestoreMalformedJsonForbiddenEvidence = [
    ...snapshotRestoreIsolationForbiddenEvidence,
    snapshotRestoreMalformedJsonPath,
    snapshotRestoreMalformedJsonPath.replaceAll('\\', '/'),
    snapshotRestoreMalformedJsonMarker,
    snapshotRestoreMalformedJsonBytes.toString('utf8'),
    snapshotRestoreMalformedJsonBytes.toString('base64'),
  ].filter(Boolean);
  ok('workspace_snapshot_restore_malformed_json_is_rejected_without_mutation',
    snapshotRestoreMalformedJsonAttempt?.status === 400
      && snapshotRestoreMalformedJsonAttempt.json?.success === false
      && snapshotRestoreMalformedJsonAttempt.json?.status === 'FAILED'
      && snapshotRestoreMalformedJsonAttempt.json?.code === 'WORKSPACE_SNAPSHOT_JSON_INVALID'
      && snapshotRestoreMalformedJsonAttempt.json?.replayed === false
      && snapshotRestoreMalformedJsonAttempt.json?.error === 'Workspace snapshot restore failed.'
      && !Object.hasOwn(snapshotRestoreMalformedJsonAttempt.json || {}, 'receipt')
      && !Object.hasOwn(snapshotRestoreMalformedJsonAttempt.json || {}, 'recovery')
      && stableStringify(snapshotRestoreMalformedJsonAfter) === stableStringify(snapshotRestoreMalformedJsonBefore)
      && !fs.existsSync(snapshotRestoreMalformedJsonPath)
      && snapshotRestoreMalformedJsonForbiddenEvidence.every(needle => !snapshotRestoreMalformedJsonEvidence.includes(needle)),
    `status=${snapshotRestoreMalformedJsonAttempt?.status} code=${snapshotRestoreMalformedJsonAttempt?.json?.code}`);
  const snapshotRestoreInvalidEnvelopeName = 'snapshot_w3b1_restore_phase_a_invalid_envelope.json';
  const snapshotRestoreInvalidEnvelopePath = path.join(safeWorkspace, snapshotRestoreModId, '.snapshots', snapshotRestoreInvalidEnvelopeName);
  const snapshotRestoreInvalidEnvelopeMarker = 'W3B1_RESTORE_INVALID_ENVELOPE_RAW_MARKER';
  const snapshotRestoreInvalidEnvelopeBytes = Buffer.from(JSON.stringify({
    savedAt: '2026-08-06T12:34:59.000Z',
    name: 'W3B1 Phase A Invalid Envelope',
    modId: snapshotRestoreModId,
    workspace: snapshotRestoreTarget,
    rawMarker: snapshotRestoreInvalidEnvelopeMarker,
  }), 'utf8');
  const snapshotRestoreInvalidEnvelopeCurrent = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const snapshotRestoreInvalidEnvelopeRequestBody = {
    modId: snapshotRestoreModId,
    snapshotName: snapshotRestoreInvalidEnvelopeName,
    expectedHead: snapshotRestoreInvalidEnvelopeCurrent.json?.workspaceHash,
    expectedSnapshotHash: snapshotRestoreInvalidEnvelopeCurrent.json?.snapshotHash,
    expectedVersion: snapshotRestoreInvalidEnvelopeCurrent.json?.version,
  };
  let snapshotRestoreInvalidEnvelopeBefore;
  let snapshotRestoreInvalidEnvelopeAttempt;
  try {
    fs.writeFileSync(snapshotRestoreInvalidEnvelopePath, snapshotRestoreInvalidEnvelopeBytes);
    snapshotRestoreInvalidEnvelopeBefore = await snapshotRestoreIsolationFingerprint();
    snapshotRestoreInvalidEnvelopeAttempt = await req(
      'POST',
      '/api/fs/restore-snapshot',
      SESSION_TOKEN,
      snapshotRestoreInvalidEnvelopeRequestBody,
      { operationId: 'forge_op_w3b1_restore_phase_a_invalid_envelope' },
    );
  } finally {
    fs.rmSync(snapshotRestoreInvalidEnvelopePath, { force: true });
  }
  const snapshotRestoreInvalidEnvelopeAfter = await snapshotRestoreIsolationFingerprint();
  const snapshotRestoreInvalidEnvelopeEvidence = `${snapshotRestoreInvalidEnvelopeAttempt?.raw || ''}\n${stableStringify(snapshotRestoreInvalidEnvelopeAttempt?.json)}`;
  const snapshotRestoreInvalidEnvelopeForbiddenEvidence = [
    ...snapshotRestoreIsolationForbiddenEvidence,
    snapshotRestoreInvalidEnvelopePath,
    snapshotRestoreInvalidEnvelopePath.replaceAll('\\', '/'),
    snapshotRestoreInvalidEnvelopeMarker,
    snapshotRestoreInvalidEnvelopeBytes.toString('utf8'),
    snapshotRestoreInvalidEnvelopeBytes.toString('base64'),
  ].filter(Boolean);
  ok('workspace_snapshot_restore_invalid_envelope_is_rejected_without_mutation',
    snapshotRestoreInvalidEnvelopeAttempt?.status === 400
      && snapshotRestoreInvalidEnvelopeAttempt.json?.success === false
      && snapshotRestoreInvalidEnvelopeAttempt.json?.status === 'FAILED'
      && snapshotRestoreInvalidEnvelopeAttempt.json?.code === 'WORKSPACE_SNAPSHOT_ENVELOPE_INVALID'
      && snapshotRestoreInvalidEnvelopeAttempt.json?.replayed === false
      && snapshotRestoreInvalidEnvelopeAttempt.json?.error === 'Workspace snapshot restore failed.'
      && !Object.hasOwn(snapshotRestoreInvalidEnvelopeAttempt.json || {}, 'receipt')
      && !Object.hasOwn(snapshotRestoreInvalidEnvelopeAttempt.json || {}, 'recovery')
      && stableStringify(snapshotRestoreInvalidEnvelopeAfter) === stableStringify(snapshotRestoreInvalidEnvelopeBefore)
      && !fs.existsSync(snapshotRestoreInvalidEnvelopePath)
      && snapshotRestoreInvalidEnvelopeForbiddenEvidence.every(needle => !snapshotRestoreInvalidEnvelopeEvidence.includes(needle)),
    `status=${snapshotRestoreInvalidEnvelopeAttempt?.status} code=${snapshotRestoreInvalidEnvelopeAttempt?.json?.code}`);

  const snapshotRestoreJunctionModId = 'w3b1_restore_phase_a_junction';
  const snapshotRestoreJunctionName = 'snapshot_w3b1_restore_phase_a_junction.json';
  const snapshotRestoreJunctionOutsideRoot = path.join(tmp, 'snapshot-restore-junction-outside');
  const snapshotRestoreJunctionOutsideModPath = path.join(snapshotRestoreJunctionOutsideRoot, snapshotRestoreJunctionModId);
  const snapshotRestoreJunctionOutsideSnapshotDir = path.join(snapshotRestoreJunctionOutsideModPath, '.snapshots');
  const snapshotRestoreJunctionOutsideSnapshotPath = path.join(snapshotRestoreJunctionOutsideSnapshotDir, snapshotRestoreJunctionName);
  const snapshotRestoreJunctionPath = path.join(safeWorkspace, snapshotRestoreJunctionModId);
  const snapshotRestoreJunctionMarker = 'W3B1_RESTORE_JUNCTION_RAW_MARKER';
  const snapshotRestoreJunctionEnvelope = {
    savedAt: '2026-08-06T12:35:00.000Z',
    name: 'W3B1 Phase A Junction Source',
    modId: snapshotRestoreJunctionModId,
    workspace: {
      ...snapshotRestoreTarget,
      id: 'snapshot_restore_phase_a_junction_target',
      snapshotRestoreRedactionMarker: snapshotRestoreJunctionMarker,
    },
  };
  const snapshotRestoreJunctionSourceBytes = Buffer.from(JSON.stringify(snapshotRestoreJunctionEnvelope), 'utf8');
  const snapshotRestoreJunctionCurrent = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const snapshotRestoreJunctionRequestBody = {
    modId: snapshotRestoreJunctionModId,
    snapshotName: snapshotRestoreJunctionName,
    expectedHead: snapshotRestoreJunctionCurrent.json?.workspaceHash,
    expectedSnapshotHash: snapshotRestoreJunctionCurrent.json?.snapshotHash,
    expectedVersion: snapshotRestoreJunctionCurrent.json?.version,
  };
  fs.mkdirSync(snapshotRestoreJunctionOutsideSnapshotDir, { recursive: true });
  fs.writeFileSync(snapshotRestoreJunctionOutsideSnapshotPath, snapshotRestoreJunctionSourceBytes);
  fs.symlinkSync(
    snapshotRestoreJunctionOutsideModPath,
    snapshotRestoreJunctionPath,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const snapshotRestoreJunctionBefore = await snapshotRestoreIsolationFingerprint();
  let snapshotRestoreJunctionAttempt;
  try {
    snapshotRestoreJunctionAttempt = await req(
      'POST',
      '/api/fs/restore-snapshot',
      SESSION_TOKEN,
      snapshotRestoreJunctionRequestBody,
      { operationId: 'forge_op_w3b1_restore_phase_a_path_unsafe' },
    );
  } finally {
    try {
      fs.unlinkSync(snapshotRestoreJunctionPath);
    } catch { /* best-effort fixture cleanup */ }
  }
  const snapshotRestoreJunctionAfter = await snapshotRestoreIsolationFingerprint();
  const snapshotRestoreJunctionEvidence = `${snapshotRestoreJunctionAttempt?.raw || ''}\n${stableStringify(snapshotRestoreJunctionAttempt?.json)}`;
  const snapshotRestoreJunctionForbiddenEvidence = [
    ...snapshotRestoreIsolationForbiddenEvidence,
    snapshotRestoreJunctionPath,
    snapshotRestoreJunctionPath.replaceAll('\\', '/'),
    snapshotRestoreJunctionOutsideRoot,
    snapshotRestoreJunctionOutsideRoot.replaceAll('\\', '/'),
    snapshotRestoreJunctionOutsideModPath,
    snapshotRestoreJunctionOutsideModPath.replaceAll('\\', '/'),
    snapshotRestoreJunctionOutsideSnapshotPath,
    snapshotRestoreJunctionOutsideSnapshotPath.replaceAll('\\', '/'),
    snapshotRestoreJunctionMarker,
    snapshotRestoreJunctionSourceBytes.toString('utf8'),
    snapshotRestoreJunctionSourceBytes.toString('base64'),
  ].filter(Boolean);
  const snapshotRestoreJunctionEvidenceHits = snapshotRestoreJunctionForbiddenEvidence.filter((needle) => snapshotRestoreJunctionEvidence.includes(needle));
  const snapshotRestoreJunctionOutsideSourceBytesAfter = fs.readFileSync(snapshotRestoreJunctionOutsideSnapshotPath);
  ok('workspace_snapshot_restore_junction_path_is_rejected_without_mutation',
    snapshotRestoreJunctionAttempt?.status === 403
      && snapshotRestoreJunctionAttempt.json?.success === false
      && snapshotRestoreJunctionAttempt.json?.status === 'FAILED'
      && snapshotRestoreJunctionAttempt.json?.code === 'WORKSPACE_SNAPSHOT_PATH_UNSAFE'
      && snapshotRestoreJunctionAttempt.json?.replayed === false
      && snapshotRestoreJunctionAttempt.json?.error === 'Workspace snapshot restore failed.'
      && !Object.hasOwn(snapshotRestoreJunctionAttempt.json || {}, 'receipt')
      && !Object.hasOwn(snapshotRestoreJunctionAttempt.json || {}, 'recovery')
      && stableStringify(snapshotRestoreJunctionAfter) === stableStringify(snapshotRestoreJunctionBefore)
      && !fs.existsSync(snapshotRestoreJunctionPath)
      && Buffer.compare(snapshotRestoreJunctionOutsideSourceBytesAfter, snapshotRestoreJunctionSourceBytes) === 0
      && snapshotRestoreJunctionEvidenceHits.length === 0,
    `snapshot restore junction-path isolation: ${stableStringify({
      status: snapshotRestoreJunctionAttempt?.status,
      code: snapshotRestoreJunctionAttempt?.json?.code,
      success: snapshotRestoreJunctionAttempt?.json?.success,
      stateUnchanged: stableStringify(snapshotRestoreJunctionAfter) === stableStringify(snapshotRestoreJunctionBefore),
      junctionRemoved: !fs.existsSync(snapshotRestoreJunctionPath),
      outsideUnchanged: Buffer.compare(snapshotRestoreJunctionOutsideSourceBytesAfter, snapshotRestoreJunctionSourceBytes) === 0,
      evidenceHits: snapshotRestoreJunctionEvidenceHits,
    })}`);

  // R11/R14: workspace conflicts carry evidence and each destructive choice has an honest
  // recovery path. All state lives under this harness's ephemeral state/data directories.
  const initialWorkspace = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const repeatWorkspace = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  ok('workspace_saved_time_is_real_not_read_time', initialWorkspace.json?.lastUpdated === repeatWorkspace.json?.lastUpdated && typeof initialWorkspace.json?.origin === 'string');
  const serverCopy = { id: 'conflict-server', name: 'Conflict Server', version: '1.0', author: 'Route', description: 'server copy', nodes: [], links: [], uiWidgets: [], uiTheme: {}, xmlPatches: [{ id: 'server-patch', action: 'add', targetFile: 'libraries/wares.xml', sel: '/wares', content: '<ware id="server"/>', note: '' }] };
  const localCopy = { ...serverCopy, id: 'conflict-local', name: 'Conflict Local', description: 'local copy', xmlPatches: [{ id: 'local-patch', action: 'add', targetFile: 'libraries/wares.xml', sel: '/wares', content: '<ware id="local"/>', note: '' }] };
  const serverWrite = await req('POST', '/api/agent/workspace', SESSION_TOKEN, { workspace: serverCopy, expectedHead: initialWorkspace.json?.workspaceHash, expectedSnapshotHash: initialWorkspace.json?.snapshotHash });
  ok('workspace_cas_write_establishes_server_copy', serverWrite.status === 200 && serverWrite.json?.success === true, `status=${serverWrite.status}`);
  const conflictWrite = await req('POST', '/api/agent/workspace', SESSION_TOKEN, { workspace: localCopy, expectedHead: initialWorkspace.json?.workspaceHash, expectedSnapshotHash: initialWorkspace.json?.snapshotHash });
  ok('workspace_conflict_returns_both_real_heads', conflictWrite.status === 409 && conflictWrite.json?.conflict?.server?.head === serverWrite.json?.workspaceHash && typeof conflictWrite.json?.conflict?.local?.head === 'string', JSON.stringify(conflictWrite.json?.conflict || {}));
  ok('workspace_conflict_returns_file_level_delta', conflictWrite.json?.conflict?.preview?.counts?.changed > 0 && Array.isArray(conflictWrite.json?.conflict?.preview?.files), JSON.stringify(conflictWrite.json?.conflict?.preview?.counts || {}));
  const beforeSnapshotConflict = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const externalThemeCopy = {
    ...beforeSnapshotConflict.json.workspace,
    uiTheme: { ...beforeSnapshotConflict.json.workspace.uiTheme, accentColor: '#abcdef' },
  };
  const externalThemeWrite = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
    workspace: externalThemeCopy,
    expectedHead: beforeSnapshotConflict.json.workspaceHash,
    expectedSnapshotHash: beforeSnapshotConflict.json.snapshotHash,
  });
  ok('snapshot_only_write_keeps_legacy_cas_but_changes_snapshot_digest',
    externalThemeWrite.status === 200
      && externalThemeWrite.json?.workspaceHash === beforeSnapshotConflict.json.workspaceHash
      && externalThemeWrite.json?.snapshotHash !== beforeSnapshotConflict.json.snapshotHash,
    JSON.stringify(externalThemeWrite.json || {}));
  const staleThemeWrite = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
    workspace: { ...beforeSnapshotConflict.json.workspace, uiTheme: { ...beforeSnapshotConflict.json.workspace.uiTheme, accentColor: '#fedcba' } },
    expectedHead: beforeSnapshotConflict.json.workspaceHash,
    expectedSnapshotHash: beforeSnapshotConflict.json.snapshotHash,
  });
  ok('snapshot_precondition_rejects_non_cas_stale_write',
    staleThemeWrite.status === 409
      && staleThemeWrite.json?.error === 'snapshot_conflict'
      && staleThemeWrite.json?.currentHead === beforeSnapshotConflict.json.workspaceHash
      && staleThemeWrite.json?.currentSnapshotHash === externalThemeWrite.json?.snapshotHash,
    JSON.stringify(staleThemeWrite.json || {}));
  const beforeIdConflict = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const externalIdWrite = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
    workspace: { ...beforeIdConflict.json.workspace, id: 'route_external_id' },
    expectedHead: beforeIdConflict.json.workspaceHash,
    expectedSnapshotHash: beforeIdConflict.json.snapshotHash,
  });
  ok('workspace_id_write_keeps_legacy_cas_but_changes_snapshot_digest',
    externalIdWrite.status === 200
      && externalIdWrite.json?.workspaceHash === beforeIdConflict.json.workspaceHash
      && externalIdWrite.json?.snapshotHash !== beforeIdConflict.json.snapshotHash,
    JSON.stringify(externalIdWrite.json || {}));
  const staleIdWrite = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
    workspace: { ...beforeIdConflict.json.workspace, id: 'route_stale_id' },
    expectedHead: beforeIdConflict.json.workspaceHash,
    expectedSnapshotHash: beforeIdConflict.json.snapshotHash,
  });
  ok('snapshot_precondition_rejects_stale_workspace_id_write',
    staleIdWrite.status === 409
      && staleIdWrite.json?.error === 'snapshot_conflict'
      && staleIdWrite.json?.currentSnapshotHash === externalIdWrite.json?.snapshotHash,
    JSON.stringify(staleIdWrite.json || {}));
  const beforeForcedId = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
  const forcedIdOnly = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
    workspace: { ...beforeForcedId.json.workspace, id: 'route_forced_id_only' },
    force: true,
  });
  ok('forced_snapshot_only_write_returns_snapshot_guarded_recovery',
    forcedIdOnly.status === 200
      && forcedIdOnly.json?.workspaceHash === beforeForcedId.json.workspaceHash
      && forcedIdOnly.json?.snapshotHash !== beforeForcedId.json.snapshotHash
      && forcedIdOnly.json?.recovery?.expectedCurrentSnapshotHash === forcedIdOnly.json.snapshotHash,
    JSON.stringify(forcedIdOnly.json || {}));
  const forcedIdHistory = await req('GET', '/api/agent/history?kind=workspace', SESSION_TOKEN);
  const forcedIdRow = (forcedIdHistory.json?.rows || []).find(row => row.recoveryId === forcedIdOnly.json?.recovery?.id);
  ok('snapshot_only_workspace_write_is_visible_with_recovery_link',
    forcedIdHistory.status === 200
      && forcedIdRow?.recoveryId === forcedIdOnly.json?.recovery?.id
      && forcedIdRow?.recoveryExpectedSnapshotHash === forcedIdOnly.json?.snapshotHash,
    JSON.stringify(forcedIdRow || {}));
  const laterSnapshotOnly = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
    workspace: {
      ...forcedIdOnly.json.workspace,
      uiTheme: { ...forcedIdOnly.json.workspace.uiTheme, accentColor: '#aabbcc' },
    },
    expectedHead: forcedIdOnly.json.workspaceHash,
    expectedSnapshotHash: forcedIdOnly.json.snapshotHash,
  });
  const staleSnapshotRecovery = await req('POST', `/api/agent/history/${forcedIdRow?.id}/revert`, SESSION_TOKEN, {});
  ok('snapshot_only_change_makes_older_workspace_recovery_stale',
    laterSnapshotOnly.status === 200
      && laterSnapshotOnly.json?.workspaceHash === forcedIdOnly.json.workspaceHash
      && staleSnapshotRecovery.status === 409
      && staleSnapshotRecovery.json?.code === 'RECOVERY_STALE'
      && staleSnapshotRecovery.json?.currentSnapshotHash === laterSnapshotOnly.json.snapshotHash,
    JSON.stringify(staleSnapshotRecovery.json || {}));
  const forcedLocal = await req('POST', '/api/agent/workspace', SESSION_TOKEN, { workspace: localCopy, force: true });
  ok('forced_workspace_overwrite_returns_recovery', forcedLocal.status === 200 && forcedLocal.json?.recovery?.kind === 'workspace' && forcedLocal.json?.recovery?.expectedCurrentHash === forcedLocal.json?.workspaceHash, JSON.stringify(forcedLocal.json?.recovery || {}));
  const workspaceHistory = await req('GET', '/api/agent/history?kind=workspace', SESSION_TOKEN);
  capabilityResponses.set('history.list', workspaceHistory);
  const forcedWorkspaceRow = (workspaceHistory.json?.rows || []).find(row => row.recoveryId === forcedLocal.json?.recovery?.id);
  ok('forced_workspace_history_is_truthfully_revertible', forcedWorkspaceRow?.revertible === true && forcedWorkspaceRow?.recoveryKind === 'workspace', JSON.stringify(forcedWorkspaceRow || {}));
  const crossWorkspaceRecovery = await req('POST', `/api/agent/history/${forcedWorkspaceRow?.id}/revert`, SESSION_TOKEN, {}, { workspaceId: SECOND_WORKSPACE_ID, clientId: SECOND_CLIENT_ID });
  ok('cross_workspace_recovery_is_invisible', crossWorkspaceRecovery.status === 404);
  const undoForcedWorkspace = await req('POST', `/api/agent/history/${forcedWorkspaceRow?.id}/revert`, SESSION_TOKEN, {});
  capabilityResponses.set('history.revert', undoForcedWorkspace);
  ok('forced_workspace_recovery_restores_prior_head', undoForcedWorkspace.status === 200 && undoForcedWorkspace.json?.workspace?.name === serverCopy.name, JSON.stringify(undoForcedWorkspace.json || {}));
  const replayForcedWorkspace = await req('POST', `/api/agent/history/${forcedWorkspaceRow?.id}/revert`, SESSION_TOKEN, {});
  ok('workspace_recovery_replay_is_rejected', replayForcedWorkspace.status === 409 && replayForcedWorkspace.json?.code === 'RECOVERY_ALREADY_USED', `status=${replayForcedWorkspace.status} code=${replayForcedWorkspace.json?.code}`);

  // The deployed filesystem role is browse/import-only. Generic edits always land in the
  // isolated workspace even while filesystemPath points at the live extensions directory.
  const routedWorkspaceWrite = await req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'must-not-exist.txt', content: 'workspace only' });
  ok('deployed_filesystem_generic_write_routes_to_workspace', routedWorkspaceWrite.status === 200 && fs.readFileSync(path.join(safeWorkspace, 'must-not-exist.txt'), 'utf8') === 'workspace only', `status=${routedWorkspaceWrite.status}`);
  ok('workspace_routed_write_did_not_touch_game', !fs.existsSync(path.join(liveExtensions, 'must-not-exist.txt')));

  // Simulate a pre-upgrade unsafe workspace. Staging/snapshot/deploy chokepoints must still refuse it.
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ ...deployedRolesConfig, modWorkspacePath: liveExtensions }));
  const runtimeWrite = await req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'must-not-exist.txt', content: 'blocked' });
  ok('old_unsafe_config_fs_write_blocked', runtimeWrite.status === 409 && runtimeWrite.json?.code === 'PROTECTED_ROOT_OVERLAP', `status=${runtimeWrite.status}`);
  ok('blocked_write_did_not_touch_game', !fs.existsSync(path.join(liveExtensions, 'must-not-exist.txt')));
  const runtimeSnapshot = await req('POST', '/api/fs/snapshot', SESSION_TOKEN, { modId: 'unsafe_fixture', workspace: { id: 'fixture', name: 'fixture' } });
  ok('old_unsafe_config_snapshot_blocked', runtimeSnapshot.status === 409, `status=${runtimeSnapshot.status}`);
  const runtimeDeploy = await req('POST', '/api/agent/deploy', SESSION_TOKEN, { workspace: { id: 'fixture', name: 'fixture', nodes: [], links: [], uiWidgets: [] } });
  ok('old_unsafe_config_staging_deploy_blocked', runtimeDeploy.status === 409, `status=${runtimeDeploy.status}`);
  const deployKeyRuntimeDeploy = await req('POST', '/api/agent/deploy', deployKey, { workspace: { id: 'fixture', name: 'fixture', nodes: [], links: [], uiWidgets: [] } });
  ok('deploy_key_reaches_deploy_handler_and_safety_guard',
    deployKeyRuntimeDeploy.status === 409 && deployKeyRuntimeDeploy.json?.code === 'PROTECTED_ROOT_OVERLAP' && !deployKeyRuntimeDeploy.json?.authorityCode,
    JSON.stringify(deployKeyRuntimeDeploy.json || {}));

  const repairedConfig = await req('POST', '/api/schema/config', SESSION_TOKEN, deployedRolesConfig);
  ok('unsafe_config_can_be_repaired', repairedConfig.status === 200, `status=${repairedConfig.status}`);

  // --- B84: deploy format toggle (loose vs CAT/DAT) -------------------------------------
  // The format is persisted server-side so every deploy surface agrees, an explicit unknown
  // value is refused rather than silently substituted, and a partial config update must not
  // blank neighbouring settings.
  // Seed a REAL schema path first. Without this the preservation check below would compare
  // undefined to undefined and pass while proving nothing.
  await req('POST', '/api/schema/config', SESSION_TOKEN, { ...deployedRolesConfig, schemaDir: referenceRoot });
  const formatDefault = await req('GET', '/api/schema/config', SESSION_TOKEN);
  ok('deploy_format_defaults_to_loose',
    formatDefault.json?.deployFormat?.format === 'loose' && formatDefault.json?.deployFormat?.source === 'default',
    `format=${formatDefault.json?.deployFormat?.format} source=${formatDefault.json?.deployFormat?.source}`);
  ok('deploy_format_options_advertised',
    Array.isArray(formatDefault.json?.deployFormat?.options) && formatDefault.json.deployFormat.options.join(',') === 'loose,catalog',
    `options=${formatDefault.json?.deployFormat?.options}`);

  const schemaPathBeforeToggle = formatDefault.json?.config?.xsdSchemaPath;
  const setCatalog = await req('POST', '/api/schema/config', SESSION_TOKEN, { deployFormat: 'catalog' });
  ok('deploy_format_catalog_saved', setCatalog.status === 200 && setCatalog.json?.config?.deployFormat === 'catalog', `status=${setCatalog.status}`);
  const afterCatalog = await req('GET', '/api/schema/config', SESSION_TOKEN);
  ok('deploy_format_catalog_persisted',
    afterCatalog.json?.deployFormat?.format === 'catalog' && afterCatalog.json?.deployFormat?.source === 'config',
    `format=${afterCatalog.json?.deployFormat?.format} source=${afterCatalog.json?.deployFormat?.source}`);
  // The toggle sends ONLY deployFormat. Omitting schemaDir must preserve it, not blank it.
  ok('partial_config_update_preserves_schema_path',
    !!schemaPathBeforeToggle && afterCatalog.json?.config?.xsdSchemaPath === schemaPathBeforeToggle,
    `before=${schemaPathBeforeToggle} after=${afterCatalog.json?.config?.xsdSchemaPath}`);

  const badFormat = await req('POST', '/api/schema/config', SESSION_TOKEN, { deployFormat: 'zipfile' });
  ok('deploy_format_unknown_rejected', badFormat.status === 400 && badFormat.json?.code === 'UNKNOWN_DEPLOY_FORMAT', `status=${badFormat.status} code=${badFormat.json?.code}`);
  const afterBadFormat = await req('GET', '/api/schema/config', SESSION_TOKEN);
  ok('rejected_deploy_format_not_persisted', afterBadFormat.json?.deployFormat?.format === 'catalog', `format=${afterBadFormat.json?.deployFormat?.format}`);

  // A bad per-request override must fail the deploy BEFORE anything is written.
  const badDeploy = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, {
    workspace: { id: 'fixture', name: 'fixture', nodes: [], links: [], uiWidgets: [] },
    deployFormat: 'tarball',
  });
  ok('deploy_verify_rejects_unknown_format', badDeploy.status === 400 && badDeploy.json?.code === 'UNKNOWN_DEPLOY_FORMAT', `status=${badDeploy.status} code=${badDeploy.json?.code}`);
  ok('rejected_format_deploy_wrote_nothing', !fs.existsSync(path.join(liveExtensions, 'fixture')));

  // #97: the staging workspace snapshot is opt-in. Default off; strictly boolean; per-request override validated before writes.
  ok('deploy_snapshots_default_off', afterBadFormat.json?.deploySnapshots?.enabled === false
    && afterBadFormat.json?.deploySnapshots?.source === 'default' && afterBadFormat.json?.deploySnapshots?.retention === 5,
    JSON.stringify(afterBadFormat.json?.deploySnapshots));
  const badSnapshots = await req('POST', '/api/schema/config', SESSION_TOKEN, { deploySnapshots: 'yes' });
  ok('deploy_snapshots_non_boolean_rejected', badSnapshots.status === 400 && badSnapshots.json?.code === 'INVALID_DEPLOY_SNAPSHOTS',
    `status=${badSnapshots.status} code=${badSnapshots.json?.code}`);
  const badSnapshotDeploy = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, {
    workspace: { id: 'fixture', name: 'fixture', nodes: [], links: [], uiWidgets: [] }, writeSnapshot: 'yes',
  });
  ok('deploy_verify_rejects_non_boolean_write_snapshot', badSnapshotDeploy.status === 400 && badSnapshotDeploy.json?.code === 'INVALID_WRITE_SNAPSHOT'
    && !fs.existsSync(path.join(liveExtensions, 'fixture')), `status=${badSnapshotDeploy.status} code=${badSnapshotDeploy.json?.code}`);
  const snapshotsOn = await req('POST', '/api/schema/config', SESSION_TOKEN, { deploySnapshots: true });
  const afterSnapshotsOn = await req('GET', '/api/schema/config', SESSION_TOKEN);
  ok('deploy_snapshots_opt_in_persisted', snapshotsOn.status === 200 && afterSnapshotsOn.json?.deploySnapshots?.enabled === true
    && afterSnapshotsOn.json?.deploySnapshots?.source === 'config', JSON.stringify(afterSnapshotsOn.json?.deploySnapshots));
  const snapshotsOff = await req('POST', '/api/schema/config', SESSION_TOKEN, { deploySnapshots: false });
  const afterSnapshotsOff = await req('GET', '/api/schema/config', SESSION_TOKEN);
  ok('deploy_snapshots_opt_out_persisted', snapshotsOff.status === 200 && afterSnapshotsOff.json?.deploySnapshots?.enabled === false
    && afterSnapshotsOff.json?.deploySnapshots?.source === 'config', JSON.stringify(afterSnapshotsOff.json?.deploySnapshots));

  const noTargetVerify = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, {});
  ok('deploy_verify_requires_an_explicit_target', noTargetVerify.status === 400 && noTargetVerify.json?.code === 'DEPLOY_TARGET_REQUIRED', `status=${noTargetVerify.status} code=${noTargetVerify.json?.code}`);
  ok('existing_failure_fields_are_preserved', noTargetVerify.json?.error?.includes('explicit path or workspace') && noTargetVerify.json?.failedStages?.includes('import'), JSON.stringify(noTargetVerify.json));
  const noTargetLegacy = await req('POST', '/api/agent/deploy', SESSION_TOKEN, {});
  ok('legacy_deploy_requires_an_explicit_workspace', noTargetLegacy.status === 400 && noTargetLegacy.json?.code === 'DEPLOY_TARGET_REQUIRED', `status=${noTargetLegacy.status} code=${noTargetLegacy.json?.code}`);

  // Kimi R3 reproduced class: deploy-verify has deliberate HTTP-200 operational failures.
  // Generic clients still need top-level failure truth and must never log "ok" over refusal.
  const malformedVerifyId = 'failure_envelope_malformed';
  const malformedVerify = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, {
    workspace: {
      id: malformedVerifyId,
      name: malformedVerifyId,
      nodes: [], links: [], uiWidgets: [],
      passthroughFiles: [{ path: 'md/broken.xml', reason: 'unmodeled', content: '<mdscript><cues><cue name="Broken"></cues></mdscript>' }],
    },
  });
  ok('http_200_deploy_failure_keeps_legacy_status', malformedVerify.status === 200 && malformedVerify.json?.ok === false, `status=${malformedVerify.status}`);
  ok('http_200_deploy_failure_has_machine_envelope', malformedVerify.json?.success === false && malformedVerify.json?.code === 'WELLFORMED_FAILED' && typeof malformedVerify.json?.error === 'string' && malformedVerify.json.error.length > 0 && malformedVerify.json?.failedStages?.includes('wellformed'), JSON.stringify(malformedVerify.json));
  ok('http_200_deploy_failure_writes_nothing', !fs.existsSync(path.join(liveExtensions, malformedVerifyId)) && !fs.existsSync(path.join(safeWorkspace, '.forge-builds', 'loose', malformedVerifyId)));

  const invalidLegacyName = 'legacy_invalid_fixture';
  const invalidLegacy = await req('POST', '/api/agent/deploy', SESSION_TOKEN, {
    workspace: {
      id: invalidLegacyName,
      name: invalidLegacyName,
      nodes: [], links: [], uiWidgets: [],
      passthroughFiles: [{
        path: 'md/unanswered.xml',
        reason: 'unmodeled',
        content: '<mdscript name="Unanswered"><cues><cue name="Start"><actions><raise_lua_event name="\'route.missing_listener\'"/></actions></cue></cues></mdscript>',
      }],
    },
  });
  ok('legacy_deploy_runs_full_project_validation', invalidLegacy.status === 409 && invalidLegacy.json?.code === 'DEPLOY_IDENTITY_MISMATCH' && invalidLegacy.json?.validation?.evidence?.modErrorCount > 0, `status=${invalidLegacy.status} body=${JSON.stringify(invalidLegacy.json || {})}`);
  ok('legacy_validation_failure_writes_nothing', !fs.existsSync(path.join(liveExtensions, invalidLegacyName)) && !fs.existsSync(path.join(safeWorkspace, '.forge-builds', 'loose', invalidLegacyName)));

  const restoreLoose = await req('POST', '/api/schema/config', SESSION_TOKEN, { deployFormat: 'loose' });
  ok('deploy_format_restored_to_loose', restoreLoose.status === 200 && restoreLoose.json?.config?.deployFormat === 'loose', `status=${restoreLoose.status}`);

  // --- B93 wave 1: stop making callers re-derive what the server already knows -------------
  // #1 discovery: the port changes every launch and nothing on disk said what it was.
  const discLatest = path.join(tmp, 'discovery', 'latest.json');
  ok('discovery_file_published', fs.existsSync(discLatest), discLatest);
  const discRec = fs.existsSync(discLatest) ? JSON.parse(fs.readFileSync(discLatest, 'utf8')) : {};
  ok('discovery_carries_port', discRec.port === PORT, `port=${discRec.port}`);
  ok('discovery_carries_no_session_token', !Object.prototype.hasOwnProperty.call(discRec, 'token'));
  ok('discovery_is_outside_mod_and_game_roots',
    !discRec.cwd || (!discLatest.includes('extensions') && !discLatest.includes('X4 Foundations')), discLatest);
  const anonSchema = await req('GET', '/api/agent/schema', null);
  ok('schema_exposes_public_instance_identity',
    anonSchema.status === 200
      && anonSchema.json?.instance?.pid === discRec.pid
      && anonSchema.json?.instance?.port === PORT
      && anonSchema.json?.instance?.startedAt === discRec.startedAt
      && typeof anonSchema.json?.instance?.mode === 'string'
      && !Object.prototype.hasOwnProperty.call(anonSchema.json?.instance || {}, 'token'),
    JSON.stringify(anonSchema.json?.instance));

  // #2 a caller must be able to tell "wrong verb" from "no such route".
  const wrongVerb = await req('GET', '/api/agent/deploy-verify', SESSION_TOKEN);
  ok('wrong_verb_returns_405', wrongVerb.status === 405 && wrongVerb.json?.code === 'METHOD_NOT_ALLOWED', `status=${wrongVerb.status}`);
  ok('wrong_verb_names_allowed_methods', Array.isArray(wrongVerb.json?.allow) && wrongVerb.json.allow.includes('POST'), JSON.stringify(wrongVerb.json?.allow));
  ok('failure_envelope_preserves_405_contract', wrongVerb.json?.success === false && wrongVerb.json?.status === 'FAILED' && Array.isArray(wrongVerb.json?.failedStages) && typeof wrongVerb.json?.error === 'string', JSON.stringify(wrongVerb.json));
  const noRoute = await req('GET', '/api/agent/definitely-not-a-route', SESSION_TOKEN);
  ok('unknown_endpoint_returns_json_404', noRoute.status === 404 && noRoute.json?.code === 'UNKNOWN_ENDPOINT', `status=${noRoute.status}`);
  ok('unknown_endpoint_is_not_the_spa_html', !String(noRoute.raw || '').includes('<!doctype'), (noRoute.raw || '').slice(0, 40));
  ok('failure_envelope_preserves_404_contract', noRoute.json?.success === false && noRoute.json?.status === 'FAILED' && Array.isArray(noRoute.json?.failedStages) && typeof noRoute.json?.error === 'string', JSON.stringify(noRoute.json));

  // #2 never 200 on a degenerate result.
  fs.mkdirSync(path.join(safeWorkspace, 'not_a_mod', 'inner_mod'), { recursive: true });
  fs.mkdirSync(path.join(safeWorkspace, 'not_a_mod', 'a_directory', 'content.xml'), { recursive: true });
  fs.mkdirSync(path.join(safeWorkspace, 'not_a_mod', 'b_blank'), { recursive: true });
  fs.mkdirSync(path.join(safeWorkspace, 'not_a_mod', 'c_unicode_blank'), { recursive: true });
  fs.writeFileSync(path.join(safeWorkspace, 'not_a_mod', 'b_blank', 'content.xml'), ' \r\n\t');
  fs.writeFileSync(path.join(safeWorkspace, 'not_a_mod', 'c_unicode_blank', 'content.xml'), '\u3000'.repeat(1366));
  fs.writeFileSync(path.join(safeWorkspace, 'not_a_mod', 'inner_mod', 'content.xml'), '<content id="inner_mod" name="Inner"/>');
  const degenerate = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: 'not_a_mod' });
  ok('non_mod_folder_import_rejected', degenerate.status === 400 && degenerate.json?.code === 'NOT_A_MOD_FOLDER', `status=${degenerate.status}`);
  ok('non_mod_folder_error_names_an_importable_mod',
    JSON.stringify(degenerate.json?.modsFoundInside) === '["inner_mod"]'
      && degenerate.json?.error?.includes('{"root":"workspace","path":"not_a_mod/inner_mod"}'),
    JSON.stringify(degenerate.json?.modsFoundInside));
  for (const child of ['a_directory', 'b_blank', 'c_unicode_blank']) {
    const invalidManifest = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: `not_a_mod/${child}` });
    ok(`import_rejects_${child}_manifest`, invalidManifest.status === 400 && invalidManifest.json?.code === 'NOT_A_MOD_FOLDER'
      && invalidManifest.json?.success === false);
  }
  const metadataOnly = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: 'not_a_mod/inner_mod' });
  ok('manifest_only_extension_imports_without_graph_nodes', metadataOnly.status === 200 && metadataOnly.json?.success === true
    && metadataOnly.json?.report?.totalFiles === 1 && metadataOnly.json?.workspace?.nodes?.length === 0);

  // #3 validate accepts the SAME {root, path} shape as mod-folder/import.
  // Own fixture: borrowing another section's mod made this assertion depend on unrelated ordering.
  const validateFixture = path.join(safeWorkspace, 'validate_path_mod');
  fs.mkdirSync(path.join(validateFixture, 'md'), { recursive: true });
  fs.writeFileSync(path.join(validateFixture, 'content.xml'), '<content id="validate_path_mod" name="Validate Path Mod" version="100"/>');
  fs.writeFileSync(
    path.join(validateFixture, 'md', 'vp.xml'),
    [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<mdscript name="VP"><cues><cue name="VP_Start"><conditions><event_game_started/></conditions>',
      '<actions><set_value name="$offer" exact="event.param3.{\'$offer\' + $si}"/><raise_lua_event name="\'route.mod.open\'"/></actions></cue></cues></mdscript>',
    ].join('\n'),
  );
  fs.mkdirSync(path.join(validateFixture, 'ui'), { recursive: true });
  fs.writeFileSync(path.join(validateFixture, 'ui', 'main.lua'), [
    'RegisterEvent("route.mod.open", function () end)',
    'payload["offer" .. payload.n] = "ready"',
    'AddUITriggeredEvent("route.mod", "log_" .. category)',
  ].join('\n'));
  const routeRuleReviewBy = new Date(Date.now() + 300 * 86_400_000).toISOString().slice(0, 10);
  fs.writeFileSync(path.join(validateFixture, 'forge.rules.json'), JSON.stringify({
    version: 1,
    suppressions: [{
      id: 'route-dynamic-listener', owner: 'route-test', reason: 'Dynamic listener is provided by the host runtime.',
      reviewBy: routeRuleReviewBy, code: 'lua_md.missing_listener', file: 'ui/main.lua', sourceRef: 'route.mod.log_',
    }],
    contracts: {
      wireKeys: [{ id: 'route-wire-offer', key: 'offer', scope: 'global', reason: 'Offer exists for every indexed step.' }],
      expectedRegisters: [{ id: 'route-register-open', event: 'route.mod.open', file: 'ui/main.lua', reason: 'MD raises this bridge event.' }],
    },
  }, null, 2));
  const validateByPath = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { root: 'workspace', path: 'validate_path_mod', detail: 'full' });
  ok('validate_accepts_root_and_path', validateByPath.status === 200 && validateByPath.json?.source?.mode === 'fromPath', `status=${validateByPath.status} mode=${validateByPath.json?.source?.mode}`);
  ok('validate_loads_root_project_rules', validateByPath.json?.source?.loaded?.includes('forge.rules.json') && validateByPath.json?.rules?.present === true && validateByPath.json?.rules?.valid === true, JSON.stringify(validateByPath.json?.rules || {}));
  ok('project_rule_contracts_keep_evidence', validateByPath.json?.rules?.matches?.length === 2, JSON.stringify(validateByPath.json?.rules?.matches || []));
  ok('reviewed_warning_suppression_is_exact_and_visible', validateByPath.json?.summary?.suppressedWarnings === 1 && validateByPath.json?.rules?.suppressed?.[0]?.ruleId === 'route-dynamic-listener' && !validateByPath.json?.flat?.some(item => item.code === 'lua_md.missing_listener'), JSON.stringify(validateByPath.json?.rules?.suppressed || []));

  const invalidRulesFixture = path.join(safeWorkspace, 'invalid_rules_mod');
  fs.mkdirSync(invalidRulesFixture, { recursive: true });
  fs.writeFileSync(path.join(invalidRulesFixture, 'content.xml'), '<content id="invalid_rules_mod" name="Invalid Rules" version="100"/>');
  fs.writeFileSync(path.join(invalidRulesFixture, 'forge.rules.json'), '{"version":2,"suppressions":[]}');
  const invalidRules = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { root: 'workspace', path: 'invalid_rules_mod', detail: 'full' });
  ok('invalid_project_rules_fail_shared_validation', invalidRules.status === 200 && invalidRules.json?.ok === false && invalidRules.json?.rules?.valid === false && invalidRules.json?.flat?.some(item => item.code === 'rules.unsupported_version'), JSON.stringify(invalidRules.json?.flat || []));

  const oversizedRulesFixture = path.join(safeWorkspace, 'oversized_rules_mod');
  fs.mkdirSync(oversizedRulesFixture, { recursive: true });
  fs.writeFileSync(path.join(oversizedRulesFixture, 'content.xml'), '<content id="oversized_rules_mod" name="Oversized Rules" version="100"/>');
  fs.writeFileSync(path.join(oversizedRulesFixture, 'forge.rules.json'), ' '.repeat(256 * 1024 + 1));
  const oversizedRules = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { root: 'workspace', path: 'oversized_rules_mod', detail: 'full' });
  ok('oversized_disk_rules_cannot_degrade_to_absent', oversizedRules.status === 200 && oversizedRules.json?.ok === false && oversizedRules.json?.source?.loaded?.includes('forge.rules.json') && oversizedRules.json?.source?.skipped?.some(item => item.path === 'forge.rules.json') && oversizedRules.json?.flat?.some(item => item.code === 'rules.file_too_large'), JSON.stringify(oversizedRules.json?.flat || []));
  const validateWrongRoot = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { root: 'nonsense', path: 'root_collision_mod' });
  ok('validate_rejects_an_invalid_root', validateWrongRoot.status === 400, `status=${validateWrongRoot.status}`);

  // #5 one "where am I?" call.
  const status = await req('GET', '/api/agent/status', SESSION_TOKEN);
  ok('status_endpoint_exists', status.status === 200 && status.json?.ok === true, `status=${status.status}`);
  ok('status_reports_port_and_roots', status.json?.port === PORT && !!status.json?.roots, `port=${status.json?.port}`);
  ok('status_reports_source_sync', typeof status.json?.sourceSync?.known === 'boolean' && typeof status.json?.sourceSync?.detail === 'string');
  ok('status_never_leaks_the_token', !JSON.stringify(status.json || {}).includes(SESSION_TOKEN));

  // --- B93 wave 2: make writes and deploys legible BEFORE they happen ----------------------
  // #7 a write must report exactly what landed, so a caller can drop its own byte-exact readback
  // instead of weakening it to tolerate the tool.
  const CR = String.fromCharCode(13);
  const NL = String.fromCharCode(10);
  const crlfBody = `line one${CR}${NL}line two${CR}${NL}`;
  const crlfWrite = await req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'crlf_probe.txt', content: crlfBody });
  ok('write_returns_a_receipt', crlfWrite.status === 200 && !!crlfWrite.json?.written, `status=${crlfWrite.status}`);
  ok('write_receipt_reports_byte_exact', crlfWrite.json?.written?.byteExact === true, JSON.stringify(crlfWrite.json?.written));
  ok('write_preserves_crlf_on_disk',
    fs.readFileSync(path.join(safeWorkspace, 'crlf_probe.txt'), 'utf8') === crlfBody,
    JSON.stringify(fs.readFileSync(path.join(safeWorkspace, 'crlf_probe.txt'), 'utf8')));
  ok('write_receipt_reports_line_endings', crlfWrite.json?.written?.lineEndings?.crlf === 2, JSON.stringify(crlfWrite.json?.written?.lineEndings));
  ok('write_receipt_carries_a_hash', /^[a-f0-9]{64}$/.test(String(crlfWrite.json?.written?.sha256 || '')));

  const parallelBodies = ['request-a-' + crypto.randomUUID(), 'request-b-' + crypto.randomUUID()];
  const [parallelA, parallelB] = await Promise.all([
    req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'parallel-a.txt', content: parallelBodies[0] }),
    req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'parallel-b.txt', content: parallelBodies[1] }),
  ]);
  const expectedParallelHashes = parallelBodies.map(body => crypto.createHash('sha256').update(body).digest('hex'));
  ok('concurrent_write_receipts_are_request_local',
    parallelA.status === 200 && parallelB.status === 200 &&
      parallelA.json?.written?.sha256 === expectedParallelHashes[0] &&
      parallelB.json?.written?.sha256 === expectedParallelHashes[1],
    `a=${parallelA.json?.written?.sha256} b=${parallelB.json?.written?.sha256}`);

  // #4 a stale canvas must not be a dead end: the refusal names the exact unblocking call.
  const staleMod = path.join(safeWorkspace, 'stale_probe_mod');
  fs.mkdirSync(path.join(staleMod, 'md'), { recursive: true });
  fs.writeFileSync(path.join(staleMod, 'content.xml'), '<content id="stale_probe_mod" name="Stale Probe" version="100"/>');
  fs.writeFileSync(path.join(staleMod, 'md', 'sp.xml'), [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<mdscript name="SP"><cues><cue name="SP_Start"><conditions><event_game_started/></conditions>',
    '<actions><set_value name="$sp" exact="1"/></actions></cue></cues></mdscript>',
  ].join(NL));
  const staleImport = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: 'stale_probe_mod' });
  ok('stale_probe_imported', staleImport.status === 200 && !!staleImport.json?.workspace, `status=${staleImport.status}`);
  // Change the folder AFTER import so the guard must fire.
  fs.writeFileSync(path.join(staleMod, 'md', 'sp2.xml'), [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<mdscript name="SP2"><cues/></mdscript>',
  ].join(NL));
  const staleDeploy = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, { workspace: staleImport.json?.workspace });
  ok('stale_source_still_blocks_deploy', staleDeploy.status === 409, `status=${staleDeploy.status}`);
  ok('stale_refusal_names_the_unblocking_call',
    /autoReimport/.test(String(staleDeploy.json?.error || '')) && !!staleDeploy.json?.remedy,
    String(staleDeploy.json?.error || '').slice(0, 120));

  // #6 dry run reports the effect and writes NOTHING.
  const dryTarget = path.join(liveExtensions, 'stale_probe_mod');
  const dryStagingTarget = path.join(safeWorkspace, '.forge-builds', 'loose', 'stale_probe_mod');
  fs.mkdirSync(path.join(dryTarget, 'md'), { recursive: true });
  fs.writeFileSync(path.join(dryTarget, 'content.xml'), '<content id="stale_probe_mod" name="Old Stale Probe" version="99"/>');
  fs.writeFileSync(path.join(dryTarget, 'md', 'sp.xml'), '<old-sp/>');
  fs.writeFileSync(path.join(dryTarget, 'md', 'sp2.xml'), '<old-sp2/>');
  fs.writeFileSync(path.join(dryTarget, 'README.md'), 'old readme\n');
  for (let i = 0; i < 39; i++) fs.writeFileSync(path.join(dryTarget, `stale-${String(i).padStart(2, '0')}.txt`), `stale-${i}\n`);
  fs.mkdirSync(path.join(dryTarget, 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(dryTarget, 'runtime', 'state.db'), 'runtime state');
  fs.mkdirSync(path.join(dryTarget, 'preserved'), { recursive: true });
  fs.writeFileSync(path.join(dryTarget, 'preserved', 'state.bin'), 'preserved state');
  fs.mkdirSync(path.join(dryTarget, 'external_runtime'), { recursive: true });
  fs.writeFileSync(path.join(dryTarget, 'external_runtime', 'state.db'), 'external runtime state');
  fs.writeFileSync(path.join(dryTarget, '.forgekeep'), 'runtime\npreserved\nexternal_runtime\n');
  fs.writeFileSync(path.join(dryTarget, '.mcp.json'), '{"mcpServers":{}}');
  fs.writeFileSync(path.join(dryTarget, '.operator-state'), 'operator state');
  const beforeDry = fs.existsSync(dryTarget);
  const beforeDryHash = beforeDry ? regularTreeHash(dryTarget) : null;
  const beforeDryStaging = fs.existsSync(dryStagingTarget);
  const beforeDryStagingHash = beforeDryStaging ? regularTreeHash(dryStagingTarget) : null;
  const dry = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, { workspace: staleImport.json?.workspace, autoReimport: true, dryRun: true });
  ok('dry_run_returns_an_effect', dry.status === 200 && dry.json?.dryRun === true && !!dry.json?.effect, `status=${dry.status}`);
  ok('dry_run_lists_files_it_would_write',
    Array.isArray(dry.json?.effect?.added) && Array.isArray(dry.json?.effect?.overwritten)
      && dry.json.effect.added.length + dry.json.effect.overwritten.length > 0,
    `added=${(dry.json?.effect?.added || []).length} overwritten=${(dry.json?.effect?.overwritten || []).length}`);
  ok('dry_run_reports_deletions_explicitly', Array.isArray(dry.json?.effect?.deleted), JSON.stringify((dry.json?.effect?.deleted || []).slice(0, 3)));
  const afterDry = fs.existsSync(dryTarget);
  const afterDryHash = afterDry ? regularTreeHash(dryTarget) : null;
  const afterDryStaging = fs.existsSync(dryStagingTarget);
  const afterDryStagingHash = afterDryStaging ? regularTreeHash(dryStagingTarget) : null;
  ok('dry_run_wrote_nothing', afterDry === beforeDry && (!beforeDry || afterDryHash === beforeDryHash) && afterDryStaging === beforeDryStaging && (!beforeDryStaging || afterDryStagingHash === beforeDryStagingHash),
    `target=${beforeDry}/${afterDry} staging=${beforeDryStaging}/${afterDryStaging}`);
  ok('dry_run_does_not_advertise_staging_path', !Object.prototype.hasOwnProperty.call(dry.json || {}, 'stagingPath'), JSON.stringify(dry.json || {}));
  ok('native_preview_has_no_deployed_byte_scope', dry.json?.deployment?.state === 'not-deployed'
    && dry.json.deployment.writeAttempted === false && dry.json.deployment.fidelityScope === 'none');
  ok('dry_run_does_not_promote_validation_baseline', dry.json?.baselinePromotion?.recorded === false && dry.json?.validationDelta?.status === 'no_baseline', JSON.stringify(dry.json?.baselinePromotion));

  // #4 autoReimport actually unblocks the deploy the guard refused.
  const deployIdentity = preview => ({ expectedModId: preview.modId, expectedSourceHash: preview.sourceHash,
    expectedArtifactHash: preview.artifactHash, expectedBindingHash: preview.bindingHash });
  const deployValidationIdentityMatches = (preview, applied) => {
    const scope = 'project-validation-inputs-v1';
    const hash = preview?.sourceHash;
    return typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)
      && [preview, applied].every(row => row?.sourceHashScope === scope && row.sourceHash === hash
        && row.validation?.evidence?.hashScope === scope && row.validation.evidence.sourceHash === hash);
  };
  const autoDeploy = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, { workspace: staleImport.json?.workspace, autoReimport: true, ...deployIdentity(dry.json) });
  ok('auto_reimport_unblocks_the_deploy', autoDeploy.status === 200 && autoDeploy.json?.ok === true, `status=${autoDeploy.status} stage=${autoDeploy.json?.stage}`);
  ok('default_deploy_preserves_validation_source_identity', Array.isArray(autoDeploy.json?.workspace?.nodes)
    && deployValidationIdentityMatches(dry.json, autoDeploy.json));
  ok('auto_reimport_deploy_writes_and_returns_staging_path', autoDeploy.json?.stagingPath === dryStagingTarget && fs.existsSync(dryStagingTarget),
    `expected=${dryStagingTarget} actual=${autoDeploy.json?.stagingPath}`);
  const stagedSnapshots = (() => {
    try { return fs.readdirSync(path.join(dryStagingTarget, '.snapshots')).filter(name => name.startsWith('snapshot_')); } catch { return []; }
  })();
  ok('default_deploy_writes_no_staging_snapshot', autoDeploy.json?.stagingSnapshot?.written === false && stagedSnapshots.length === 0,
    `${JSON.stringify(autoDeploy.json?.stagingSnapshot)} files=${stagedSnapshots.length}`);
  ok('verified_deploy_returns_ready_recovery', autoDeploy.json?.recovery?.kind === 'deploy' && /^[a-f0-9]{64}$/.test(String(autoDeploy.json?.recovery?.expectedCurrentHash || '')), JSON.stringify(autoDeploy.json?.recovery || {}));
  ok('only_clean_successful_deploy_promotes_last_green_baseline', autoDeploy.json?.baselinePromotion?.recorded === autoDeploy.json?.validation?.clean && (autoDeploy.json?.checklist || []).some(c => c.id === 'baseline' && c.status === (autoDeploy.json?.validation?.clean ? 'pass' : 'warn')), JSON.stringify(autoDeploy.json?.baselinePromotion));
  ok('auto_reimport_is_reported_not_silent',
    (autoDeploy.json?.checklist || []).some(c => c.id === 'source-sync' && /re-imported/i.test(c.detail || '')),
    JSON.stringify((autoDeploy.json?.checklist || []).find(c => c.id === 'source-sync')));

  const effectSummary = effect => ({
    added: (effect?.added || []).length,
    overwritten: (effect?.overwritten || []).length,
    deleted: (effect?.deleted || []).length,
    preserved: (effect?.preserved || []).length,
    bytes: Number(effect?.totalBytes) || 0,
  });
  const expectedDeployEffect = effectSummary(dry.json?.effect);
  ok('successful_deploy_returns_exact_planner_effect',
    JSON.stringify(effectSummary(autoDeploy.json?.effect)) === JSON.stringify(expectedDeployEffect),
    JSON.stringify({ expected: expectedDeployEffect, actual: effectSummary(autoDeploy.json?.effect) }));
  ok('successful_deploy_applies_planned_file_effect',
    (dry.json?.effect?.added || []).every(entry => fs.existsSync(path.join(dryTarget, ...entry.path.split('/'))))
      && (dry.json?.effect?.overwritten || []).every(entry => fs.existsSync(path.join(dryTarget, ...entry.path.split('/'))))
      && (dry.json?.effect?.deleted || []).every(entry => !fs.existsSync(path.join(dryTarget, ...entry.path.split('/'))))
      && (dry.json?.effect?.preserved || []).every(entry => fs.existsSync(path.join(dryTarget, ...entry.split('/')))),
    JSON.stringify(effectSummary(dry.json?.effect)));

  // #9 the ledger row for that deploy carries its file effect.
  const histAfterDeploy = await req('GET', '/api/agent/history?kind=deploy', SESSION_TOKEN);
  const deployRow = (histAfterDeploy.json?.rows || [])[0];
  ok('deploy_row_records_exact_file_effect',
    JSON.stringify(deployRow?.fileEffect) === JSON.stringify(expectedDeployEffect),
    JSON.stringify({ expected: expectedDeployEffect, actual: deployRow?.fileEffect }));
  ok('native_commit_reports_verified_byte_scope', autoDeploy.json?.deployment?.state === 'deployed'
    && autoDeploy.json.deployment.writeAttempted === true && autoDeploy.json.deployment.fidelityScope === 'current-deployment');
  ok('verified_deploy_row_is_truthfully_revertible', deployRow?.revertible === true && deployRow?.recoveryId === autoDeploy.json?.recovery?.id, JSON.stringify(deployRow || {}));

  // A known duplicate refuses before writes. A later duplicate still triggers rollback.
  const duplicateBody = { workspace: staleImport.json?.workspace, autoReimport: true };
  const blockedDlcInventory = path.join(referenceRoot, 'extensions');
  const corpusRefusalRoots = [dryTarget, dryStagingTarget, path.join(dataDir, 'action-receipts')];
  const beforeCorpusRefusal = corpusRefusalRoots.map(regularTreeHash);
  fs.writeFileSync(blockedDlcInventory, 'This fixture path is a file, not a DLC directory.', { flag: 'wx' });
  try {
    for (const alias of ['/api/agent/deploy', '/api/agent/deploy-verify']) {
      const denied = await req('POST', alias, SESSION_TOKEN, { ...duplicateBody, dryRun: true });
      const blocked = denied.json;
      ok(`native_${alias.split('/').pop()}_unavailable_dlc_inventory_is_preflight_refusal`,
        denied.status === 503 && blocked?.ok === false && blocked?.stage === 'preflight'
        && blocked?.code === 'DEPLOY_CORPUS_UNAVAILABLE' && blocked?.corpus?.resource === 'dlc-inventory'
        && blocked?.validation?.outcome === 'incomplete-checks' && blocked?.validation?.clean === false
        && blocked?.deployment?.writeAttempted === false && blocked?.bindingHash === undefined
        && blocked?.checklist?.some(row => row.id === 'reference-corpus' && row.status === 'fail')
        && JSON.stringify(corpusRefusalRoots.map(regularTreeHash)) === JSON.stringify(beforeCorpusRefusal),
        `status=${denied.status} code=${blocked?.code}`);
    }
  } finally {
    fs.unlinkSync(blockedDlcInventory);
  }
  const beforeDuplicate = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, { ...duplicateBody, dryRun: true });
  const duplicateApply = { ...duplicateBody, ...deployIdentity(beforeDuplicate.json),
    expectedTargetFingerprint: beforeDuplicate.json?.targetFingerprint };
  const targetBeforeFailedDeploy = regularTreeHash(dryTarget);
  const stagingBeforeFailedDeploy = regularTreeHash(dryStagingTarget);
  const receiptsBeforeRefusal = regularTreeHash(path.join(dataDir, 'action-receipts'));
  const selectedManifest = path.join(dryTarget, 'content.xml');
  const selectedManifestBytes = fs.readFileSync(selectedManifest);
  const foreignId = 'forge_foreign_target_incumbent';
  fs.writeFileSync(selectedManifest, `<content id="${foreignId}" name="Foreign incumbent" version="100"/>`);
  try {
    const foreignTargetHash = regularTreeHash(dryTarget);
    const occupied = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, { ...duplicateBody, dryRun: true });
    const occupiedApply = await req('POST', '/api/agent/deploy', SESSION_TOKEN, {
      ...duplicateBody, ...deployIdentity(occupied.json), expectedTargetFingerprint: occupied.json?.targetFingerprint,
    });
    ok('selected_foreign_manifest_refuses_preview_and_apply_before_writes',
      [occupied, occupiedApply].every(result => result.status === 409 && result.json?.code === 'DEPLOY_TARGET_EXTENSION_ID_MISMATCH'
        && result.json?.artifactFolder === path.basename(dryTarget) && result.json?.installedContentId === foreignId
        && result.json?.deployment?.writeAttempted === false)
      && regularTreeHash(dryTarget) === foreignTargetHash && regularTreeHash(dryStagingTarget) === stagingBeforeFailedDeploy
      && regularTreeHash(path.join(dataDir, 'action-receipts')) === receiptsBeforeRefusal, JSON.stringify(occupiedApply.json?.code));
  } finally {
    fs.writeFileSync(selectedManifest, selectedManifestBytes);
  }
  const duplicateDir = path.join(liveExtensions, 'duplicate_stale_probe');
  const duplicateManifest = path.join(duplicateDir, 'content.xml');
  fs.mkdirSync(duplicateDir, { recursive: true });
  fs.writeFileSync(duplicateManifest, '<content id="stale_probe_mod" name="Duplicate" version="100"/>');
  const duplicatePreview = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, { ...duplicateBody, dryRun: true });
  const early = await req('POST', '/api/agent/deploy', SESSION_TOKEN, duplicateApply);
  ok('installed_duplicate_refuses_before_target_staging_or_receipt_writes',
    [duplicatePreview, early].every(result => result.status === 409 && result.json?.code === 'DEPLOY_DUPLICATE_EXTENSION_ID'
      && result.json?.conflictingFolders?.includes('duplicate_stale_probe') && result.json?.deployment?.writeAttempted === false)
    && regularTreeHash(dryTarget) === targetBeforeFailedDeploy && regularTreeHash(dryStagingTarget) === stagingBeforeFailedDeploy
    && regularTreeHash(path.join(dataDir, 'action-receipts')) === receiptsBeforeRefusal, JSON.stringify(early.json?.code));
  fs.unlinkSync(duplicateManifest);
  fs.rmdirSync(duplicateDir);

  const lateDir = path.join(liveExtensions, 'introduced-after-activation');
  const lateManifest = path.join(lateDir, 'content.xml');
  const lateSourceName = 'late-duplicate-proof.txt';
  fs.writeFileSync(path.join(staleMod, lateSourceName), 'Selected bytes for the late-duplicate rollback proof.');
  const latePreview = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, { ...duplicateBody, dryRun: true });
  const lateApply = { ...duplicateBody, ...deployIdentity(latePreview.json),
    expectedTargetFingerprint: latePreview.json?.targetFingerprint };
  const beforeLateReceipts = new Set(actionReceiptFiles());
  fs.writeFileSync(lateDuplicateTrigger, 'trigger');
  const failedDeploy = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, lateApply);
  ok('failed_post_write_deploy_rolls_back_exactly', failedDeploy.status === 200 && failedDeploy.json?.ok === false
    && failedDeploy.json?.doctor?.blocking?.some(f => f.code === 'ext.duplicate_id')
    && failedDeploy.json?.rollback?.applied === true && regularTreeHash(dryTarget) === targetBeforeFailedDeploy
    && !fs.existsSync(path.join(dryTarget, lateSourceName)) && !fs.existsSync(lateDuplicateTrigger)
    && fs.existsSync(lateManifest), JSON.stringify(failedDeploy.json?.rollback || {}));
  ok('native_rollback_has_no_current_byte_scope', failedDeploy.json?.deployment?.state === 'attempted'
    && failedDeploy.json.deployment.writeAttempted === true && failedDeploy.json.deployment.fidelityScope === 'none');
  ok('failed_deploy_exposes_no_later_recovery', !failedDeploy.json?.recovery, JSON.stringify(failedDeploy.json?.recovery || null));
  const lateReceipts = actionReceiptFiles().filter(name => !beforeLateReceipts.has(name))
    .map(name => JSON.parse(fs.readFileSync(path.join(dataDir, 'action-receipts', name), 'utf8')));
  ok('late_duplicate_records_exactly_one_rolled_back_deploy', lateReceipts.length === 1
    && lateReceipts[0].status === 'rolled_back' && lateReceipts[0].rollback?.status === 'performed');
  if (fs.existsSync(lateManifest)) {
    fs.unlinkSync(lateManifest);
    fs.rmdirSync(lateDir);
  }

  const beforeWrongFaultWorkspace = regularTreeHash(dryTarget);
  const wrongFaultWorkspace = await req('POST', '/api/agent/deploy-verify', deployKey,
    { ...duplicateBody, dryRun: true });
  ok('lost_reply_fixture_refuses_the_wrong_workspace_before_writes', wrongFaultWorkspace.status === 409
    && wrongFaultWorkspace.json?.code === 'DEPLOY_WORKSPACE_MOD_MISMATCH'
    && wrongFaultWorkspace.json?.deployment?.writeAttempted === false
    && wrongFaultWorkspace.json?.addressedWorkspaceId === WORKSPACE_ID
    && wrongFaultWorkspace.json?.requestedModId === 'stale_probe_mod'
    && wrongFaultWorkspace.json?.keyWorkspaceBinding === 'bound'
    && !Object.prototype.hasOwnProperty.call(wrongFaultWorkspace.json || {}, 'matchingWorkspaceId')
    && wrongFaultWorkspace.json?.nextActor === 'studio'
    && typeof wrongFaultWorkspace.json?.action === 'string'
    && wrongFaultWorkspace.json.action.includes('STUDIO_SESSION_REQUIRED')
    && regularTreeHash(dryTarget) === beforeWrongFaultWorkspace);
  const faultClientId = 'client_route_fault_' + process.pid;
  const faultCreated = await req('POST', '/api/agent/workspaces', SESSION_TOKEN, {
    clientId: faultClientId, workspace: staleImport.json?.workspace,
  }, { clientId: faultClientId });
  const faultWorkspaceId = String(faultCreated.json?.workspaceId || '');
  if (faultCreated.status !== 201 || !/^ws_[a-f0-9]{24}$/i.test(faultWorkspaceId) || faultWorkspaceId === WORKSPACE_ID) {
    throw new Error('Could not create the isolated lost-reply fixture workspace: ' + faultCreated.status);
  }
  const faultAddress = { workspaceId: faultWorkspaceId, clientId: faultClientId };
  const faultMint = await req('POST', '/api/agent/keys', SESSION_TOKEN, {
    label: 'route-int-fault-deploy', scope: 'deploy', ttl: '1h',
  }, faultAddress);
  const faultDeployKey = faultMint.json?.token || faultMint.json?.key;
  if (!faultDeployKey || faultMint.json?.record?.workspaceId !== faultWorkspaceId) {
    throw new Error('Could not mint the workspace-bound lost-reply fixture key: ' + faultMint.status);
  }
  const faultRequest = (method, url, body, options) => req(method, url, faultDeployKey, body, { ...options, ...faultAddress });
  const faultPreview = async () => {
    const preview = await faultRequest('POST', '/api/agent/deploy-verify', { ...duplicateBody, dryRun: true });
    const info = preview.json || {};
    const hashes = [info.sourceHash, info.artifactHash, info.bindingHash, info.targetFingerprint];
    if (preview.status !== 200 || info.ok !== true || info.workspaceId !== faultWorkspaceId
        || info.modId !== 'stale_probe_mod' || info.workspaceModId !== info.modId
        || !hashes.every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))) {
      throw new Error('The isolated lost-reply preview did not bind the expected fixture: ' + preview.status + ' ' + (info.code || ''));
    }
    return preview;
  };

  // An addressed rollback must retain its evidence when the terminal write and first reply both fail.
  const operationId = 'forge_op_' + crypto.randomBytes(16).toString('hex');
  const guardedPreview = await faultPreview();
  const guardedApply = { ...duplicateBody, ...deployIdentity(guardedPreview.json || {}),
    expectedTargetFingerprint: guardedPreview.json?.targetFingerprint, dryRun: false };
  const sourceBeforeRollbackFault = regularTreeHash(staleMod);
  const replyFaultMarker = lateDuplicateTrigger + '.reply-fault';
  fs.writeFileSync(lateDuplicateTrigger, operationId);
  try {
    const refused = await faultRequest('POST', '/api/agent/deploy', guardedApply, { operationId });
    const observed = fs.existsSync(replyFaultMarker) ? JSON.parse(fs.readFileSync(replyFaultMarker, 'utf8')) : null;
    const lookup = '/api/agent/status?deployOperationId=' + operationId;
    const status = await faultRequest('GET', lookup);
    const receipt = status.json?.receipt;
    const recoveryPath = observed && path.join(dataDir, 'recoveries', observed.recoveryId, 'record.json');
    const recovery = recoveryPath && fs.existsSync(recoveryPath) ? JSON.parse(fs.readFileSync(recoveryPath, 'utf8')) : null;
    const rollbackStayedExact = () => regularTreeHash(dryTarget) === targetBeforeFailedDeploy
      && regularTreeHash(staleMod) === sourceBeforeRollbackFault;
    ok('late_doctor_rollback_reply_retains_exact_restore_and_diagnostics', observed && refused.status === 507
      && refused.json?.code === 'DEPLOY_ROLLBACK_RECEIPT_UNCONFIRMED'
      && refused.json?.doctor?.blocking?.some(finding => finding.code === 'ext.duplicate_id')
      && refused.json?.rollback?.applied === true && refused.json?.deployment?.fidelityScope === 'none'
      && !refused.json?.recovery && rollbackStayedExact(), JSON.stringify({ status: refused.status, code: refused.json?.code }));
    ok('late_doctor_rollback_reply_preserves_prepared_hash_and_recovery', observed && status.status === 200
      && status.json?.outcome === 'unknown' && receipt?.status === 'prepared' && receipt.id === observed.id
      && receipt.hash === observed.hash && recovery?.status === 'preparing'
      && recovery.writeAdmission?.phase === 'started-v1' && recovery.stagedEvidence?.preparedReceiptHash === observed.hash
      && !recovery.postcheckEvidence && !status.json?.postchecks);
    if (fs.existsSync(lateManifest)) {
      fs.unlinkSync(lateManifest);
      fs.rmdirSync(lateDir);
    }
    const receiptRoot = path.join(dataDir, 'action-receipts');
    const recoveryRoot = path.join(dataDir, 'recoveries');
    const receiptBeforeReplay = regularTreeHash(receiptRoot);
    const recoveryBeforeReplay = regularTreeHash(recoveryRoot);
    const replay = await faultRequest('POST', '/api/agent/deploy', guardedApply, { operationId });
    ok('late_doctor_rollback_same_attempt_refuses_a_second_write', replay.status === 409
      && replay.json?.code === 'DEPLOY_OPERATION_ALREADY_RECORDED'
      && replay.json?.deployment?.writeAttempted === false && rollbackStayedExact()
      && regularTreeHash(receiptRoot) === receiptBeforeReplay && regularTreeHash(recoveryRoot) === recoveryBeforeReplay);
  } finally {
    if (fs.existsSync(lateDuplicateTrigger)) fs.unlinkSync(lateDuplicateTrigger);
    if (fs.existsSync(replyFaultMarker)) fs.unlinkSync(replyFaultMarker);
    if (fs.existsSync(lateManifest)) {
      fs.unlinkSync(lateManifest);
      fs.rmdirSync(lateDir);
    }
  }

  // Receipt recovery survives a lost reply after verified output was restored.
  const finalizeOperationId = 'forge_op_' + crypto.randomBytes(16).toString('hex');
  const finalizePreview = await faultPreview();
  const finalizeApply = { ...duplicateBody, ...deployIdentity(finalizePreview.json || {}),
    expectedTargetFingerprint: finalizePreview.json?.targetFingerprint, dryRun: false };
  fs.writeFileSync(lateDuplicateTrigger, 'finalize:' + finalizeOperationId);
  try {
    const ending = await faultRequest('POST', '/api/agent/deploy-verify', finalizeApply, { operationId: finalizeOperationId });
    const marker = fs.existsSync(replyFaultMarker) ? JSON.parse(fs.readFileSync(replyFaultMarker, 'utf8')) : null;
    const status = await faultRequest('GET', '/api/agent/status?deployOperationId=' + finalizeOperationId);
    const receipt = status.json?.receipt;
    const recoveryRoot = path.join(dataDir, 'recoveries');
    const file = marker && path.join(recoveryRoot, marker.recoveryId, 'record.json');
    const recovery = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    const exact = () => regularTreeHash(dryTarget) === targetBeforeFailedDeploy
      && regularTreeHash(staleMod) === sourceBeforeRollbackFault;
    ok('verified_deploy_lost_reply_restores_the_exact_target', marker?.headersSent === true
      && marker.commitRefused === true && ending.status === 0 && exact()
      && !fs.existsSync(lateDuplicateTrigger) && !fs.existsSync(lateManifest));
    ok('verified_deploy_lost_reply_preserves_ready_recovery', marker && status.status === 200
      && status.json?.outcome === 'unknown' && receipt?.status === 'prepared'
      && receipt.id === marker.id && receipt.hash === marker.hash && recovery?.status === 'ready'
      && recovery.stagedEvidence?.preparedReceiptHash === marker.hash
      && typeof recovery.postcheckEvidence?.hash === 'string');
    const owners = [recoveryRoot, path.join(dataDir, 'action-receipts')];
    const beforeReplay = owners.map(regularTreeHash);
    const replay = await faultRequest('POST', '/api/agent/deploy', finalizeApply, { operationId: finalizeOperationId });
    ok('verified_deploy_lost_reply_duplicate_is_nonmutating', replay.status === 409
      && replay.json?.code === 'DEPLOY_OPERATION_ALREADY_RECORDED'
      && replay.json?.deployment?.writeAttempted === false && exact()
      && owners.every((root, index) => regularTreeHash(root) === beforeReplay[index]));
  } finally {
    if (fs.existsSync(lateDuplicateTrigger)) fs.unlinkSync(lateDuplicateTrigger);
    if (fs.existsSync(replyFaultMarker)) fs.unlinkSync(replyFaultMarker);
  }

  const undoDeploy = await req('POST', `/api/agent/history/${deployRow?.id}/revert`, SESSION_TOKEN, {});
  ok('deployment_history_undo_restores_exact_pre_state',
    undoDeploy.status === 200 && undoDeploy.json?.priorExisted === true && regularTreeHash(dryTarget) === beforeDryHash,
    JSON.stringify(undoDeploy.json || {}));
  const replayDeploy = await req('POST', `/api/agent/history/${deployRow?.id}/revert`, SESSION_TOKEN, {});
  ok('deployment_recovery_replay_is_rejected', replayDeploy.status === 409 && replayDeploy.json?.code === 'RECOVERY_ALREADY_USED', `status=${replayDeploy.status} code=${replayDeploy.json?.code}`);

  // #146 Slice 1 + #147: explicit unbound account-level keys & actionable DEPLOY_WORKSPACE_MOD_MISMATCH guidance.
  const unboundMods = ['unbound_mod_a', 'unbound_mod_b', 'unbound_mod_c'];
  try {
    for (const modName of unboundMods) {
      const modDir = path.join(safeWorkspace, modName);
      fs.mkdirSync(path.join(modDir, 'md'), { recursive: true });
      fs.writeFileSync(path.join(modDir, 'content.xml'), `<?xml version="1.0" encoding="utf-8"?>\n<content id="${modName}" name="${modName}" description="Route fixture" author="RouteInt" version="100"/>\n`);
      fs.writeFileSync(path.join(modDir, 'md', `${modName}.xml`), [
        '<?xml version="1.0" encoding="utf-8"?>',
        `<mdscript name="${modName}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="md.xsd">`,
        '  <cues><cue name="Init" instantiate="false"><conditions><event_game_loaded/></conditions><actions><set_value name="$ok" exact="true"/></actions></cue></cues>',
        '</mdscript>',
      ].join(NL));
    }
    const importA = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: 'unbound_mod_a' });
    const importB = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: 'unbound_mod_b' });
    const importC = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: 'unbound_mod_c' });
    const clientUnboundA = `client_route_unbound_a_${process.pid}`;
    const clientUnboundB = `client_route_unbound_b_${process.pid}`;
    const wsCreatedA = await req('POST', '/api/agent/workspaces', SESSION_TOKEN, { clientId: clientUnboundA, workspace: importA.json?.workspace }, { clientId: clientUnboundA });
    const wsCreatedB = await req('POST', '/api/agent/workspaces', SESSION_TOKEN, { clientId: clientUnboundB, workspace: importB.json?.workspace }, { clientId: clientUnboundB });
    const wsA = String(wsCreatedA.json?.workspaceId || '');
    const wsB = String(wsCreatedB.json?.workspaceId || '');
    ok('unbound_fixture_workspaces_created', wsCreatedA.status === 201 && wsCreatedB.status === 201 && !!wsA && !!wsB && wsA !== wsB, `wsA=${wsA} wsB=${wsB}`);

    const conflictMint = await req('POST', '/api/agent/keys', SESSION_TOKEN, {
      label: 'route-int-unbound-conflict', scope: 'all', ttl: '1h', workspaceBinding: 'unbound', workspaceId: wsA,
    }, { workspaceId: wsA, clientId: clientUnboundA });
    ok('unbound_key_with_workspaceId_rejected', conflictMint.status === 400 && conflictMint.json?.code === 'AGENT_KEY_WORKSPACE_BINDING_CONFLICT', `status=${conflictMint.status} code=${conflictMint.json?.code}`);

    const invalidBindingMint = await req('POST', '/api/agent/keys', SESSION_TOKEN, {
      label: 'route-int-unbound-invalid', scope: 'all', ttl: '1h', workspaceBinding: 'everywhere',
    }, { workspaceId: wsA, clientId: clientUnboundA });
    ok('invalid_workspaceBinding_value_rejected', invalidBindingMint.status === 400 && invalidBindingMint.json?.code === 'AGENT_KEY_WORKSPACE_BINDING_INVALID', `status=${invalidBindingMint.status} code=${invalidBindingMint.json?.code}`);

    const unboundMint = await req('POST', '/api/agent/keys', SESSION_TOKEN, {
      label: 'route-int-unbound-all', scope: 'all', ttl: '1h', workspaceBinding: 'unbound',
    }, { workspaceId: wsA, clientId: clientUnboundA });
    const unboundToken = unboundMint.json?.token;
    const unboundKeyId = unboundMint.json?.record?.id;
    ok('unbound_all_key_minted_ignoring_ambient_workspace', unboundMint.status === 200
      && typeof unboundToken === 'string' && unboundToken.startsWith('x4fk_')
      && unboundMint.json?.record?.scope === 'all'
      && unboundMint.json?.record?.workspaceBinding === 'unbound'
      && unboundMint.json?.record?.workspaceId === undefined, JSON.stringify(unboundMint.json?.record || {}));

    const unboundWsList = await req('GET', '/api/agent/workspaces', unboundToken, undefined, { workspaceId: '' });
    const listedIds = new Set((unboundWsList.json?.workspaces || []).map(row => row.workspaceId));
    ok('unbound_key_lists_all_workspaces', unboundWsList.status === 200 && listedIds.has(wsA) && listedIds.has(wsB), `count=${listedIds.size}`);

    const bootA = await req('POST', '/api/agent/workspaces/bootstrap', unboundToken, { workspaceId: wsA }, { workspaceId: '' });
    const bootB = await req('POST', '/api/agent/workspaces/bootstrap', unboundToken, {}, { workspaceId: wsB });
    ok('unbound_key_bootstraps_multiple_workspaces', bootA.status === 200 && bootA.json?.workspaceId === wsA && bootB.status === 200 && bootB.json?.workspaceId === wsB);

    const effNone = await req('GET', '/api/agent/capabilities/effective', unboundToken, undefined, { workspaceId: '' });
    const effA = await req('GET', '/api/agent/capabilities/effective', unboundToken, undefined, { workspaceId: wsA });
    const effB = await req('GET', '/api/agent/capabilities/effective', unboundToken, undefined, { workspaceId: wsB });
    const actorKeysA = Object.keys(effA.json?.actor || {}).sort();
    const actorKeysB = Object.keys(effB.json?.actor || {}).sort();
    ok('unbound_key_effective_capabilities_follow_x_workspace_id',
      effNone.status === 400 && effNone.json?.code === 'WORKSPACE_ID_REQUIRED'
      && effA.status === 200
      && JSON.stringify(actorKeysA) === JSON.stringify(['keyId', 'kind', 'label', 'scope', 'workspaceId'])
      && effA.json?.actor?.workspaceId === wsA
      && !(effA.json?.exclusions || []).some(e => e.code === 'CAPABILITY_WORKSPACE_REQUIRED')
      && effB.status === 200
      && JSON.stringify(actorKeysB) === JSON.stringify(['keyId', 'kind', 'label', 'scope', 'workspaceId'])
      && effB.json?.actor?.workspaceId === wsB
      && !(effB.json?.exclusions || []).some(e => e.code === 'CAPABILITY_WORKSPACE_REQUIRED'),
      JSON.stringify({ noneStatus: effNone.status, noneCode: effNone.json?.code, actorKeysA, aWs: effA.json?.actor?.workspaceId, bWs: effB.json?.actor?.workspaceId }));

    const missingWsApply = await req('POST', '/api/agent/deploy-verify', unboundToken, { workspace: importA.json?.workspace }, { workspaceId: '' });
    ok('unbound_key_non_dryrun_deploy_without_workspace_header_returns_400', missingWsApply.status === 400 && missingWsApply.json?.code === 'WORKSPACE_ID_REQUIRED', `status=${missingWsApply.status} code=${missingWsApply.json?.code}`);

    const previewA = await req('POST', '/api/agent/deploy-verify', unboundToken, { workspace: importA.json?.workspace, dryRun: true }, { workspaceId: wsA });
    const previewB = await req('POST', '/api/agent/deploy-verify', unboundToken, { workspace: importB.json?.workspace, dryRun: true }, { workspaceId: wsB });
    ok('unbound_key_deploy_verify_succeeds_across_workspaces', previewA.status === 200 && previewA.json?.ok === true && previewA.json?.modId === 'unbound_mod_a'
      && previewB.status === 200 && previewB.json?.ok === true && previewB.json?.modId === 'unbound_mod_b');

    const mismatchKnown = await req('POST', '/api/agent/deploy-verify', unboundToken, { workspace: importB.json?.workspace, dryRun: true }, { workspaceId: wsA });
    ok('unbound_deploy_verify_mismatch_guides_agent_to_matching_workspace', mismatchKnown.status === 409
      && mismatchKnown.json?.code === 'DEPLOY_WORKSPACE_MOD_MISMATCH'
      && mismatchKnown.json?.addressedWorkspaceId === wsA
      && mismatchKnown.json?.addressedModId === 'unbound_mod_a'
      && mismatchKnown.json?.requestedModId === 'unbound_mod_b'
      && mismatchKnown.json?.keyWorkspaceBinding === 'unbound'
      && mismatchKnown.json?.matchingWorkspaceId === wsB
      && mismatchKnown.json?.nextActor === 'agent'
      && typeof mismatchKnown.json?.action === 'string'
      && mismatchKnown.json.action.includes(wsB), JSON.stringify(mismatchKnown.json || {}));

    const mismatchUnknown = await req('POST', '/api/agent/deploy-verify', unboundToken, { workspace: importC.json?.workspace, dryRun: true }, { workspaceId: wsA });
    ok('unbound_deploy_verify_unregistered_mod_guides_to_provision', mismatchUnknown.status === 409
      && mismatchUnknown.json?.code === 'DEPLOY_WORKSPACE_MOD_MISMATCH'
      && mismatchUnknown.json?.addressedWorkspaceId === wsA
      && mismatchUnknown.json?.addressedModId === 'unbound_mod_a'
      && mismatchUnknown.json?.requestedModId === 'unbound_mod_c'
      && mismatchUnknown.json?.keyWorkspaceBinding === 'unbound'
      && mismatchUnknown.json?.matchingWorkspaceId === null
      && mismatchUnknown.json?.nextActor === 'agent'
      && typeof mismatchUnknown.json?.action === 'string'
      && mismatchUnknown.json.action.includes('POST /api/agent/workspaces'), JSON.stringify(mismatchUnknown.json || {}));

    const boundMintA = await req('POST', '/api/agent/keys', SESSION_TOKEN, {
      label: 'route-int-bound-a', scope: 'deploy', ttl: '1h', workspaceBinding: 'bound',
    }, { workspaceId: wsA, clientId: clientUnboundA });
    const boundTokenA = boundMintA.json?.token;
    const boundMismatch = await req('POST', '/api/agent/deploy-verify', boundTokenA, { workspace: importB.json?.workspace, dryRun: true }, { workspaceId: wsA });
    ok('bound_deploy_verify_mismatch_omits_matching_workspace_id', boundMismatch.status === 409
      && boundMismatch.json?.code === 'DEPLOY_WORKSPACE_MOD_MISMATCH'
      && boundMismatch.json?.keyWorkspaceBinding === 'bound'
      && !Object.prototype.hasOwnProperty.call(boundMismatch.json || {}, 'matchingWorkspaceId')
      && boundMismatch.json?.nextActor === 'studio', JSON.stringify(boundMismatch.json || {}));

    const boundProvision = await req('POST', '/api/agent/workspaces', boundTokenA, { path: 'unbound_mod_c' }, { workspaceId: '' });
    ok('bound_key_cannot_provision_second_workspace', boundProvision.status === 403 && boundProvision.json?.code === 'UNBOUND_AGENT_KEY_REQUIRED', `status=${boundProvision.status} code=${boundProvision.json?.code}`);

    const duplicateProvision = await req('POST', '/api/agent/workspaces', unboundToken, { path: 'unbound_mod_a' }, { workspaceId: '' });
    ok('unbound_provision_rejects_already_registered_mod_with_existing_id', duplicateProvision.status === 409
      && duplicateProvision.json?.code === 'WORKSPACE_MOD_ALREADY_REGISTERED'
      && duplicateProvision.json?.existingWorkspaceId === wsA, JSON.stringify(duplicateProvision.json || {}));

    const wrongIdProvision = await req('POST', '/api/agent/workspaces', unboundToken, { path: 'unbound_mod_c', modId: 'wrong_mod_id' }, { workspaceId: '' });
    ok('unbound_provision_rejects_content_id_mismatch', wrongIdProvision.status === 409 && wrongIdProvision.json?.code === 'WORKSPACE_MOD_ID_MISMATCH', JSON.stringify(wrongIdProvision.json || {}));

    const provisionC = await req('POST', '/api/agent/workspaces', unboundToken, {
      path: 'unbound_mod_c', reason: 'route-int second mod provisioning',
    }, { workspaceId: '' });
    const wsC = String(provisionC.json?.workspaceId || '');
    const previewC = await req('POST', '/api/agent/deploy-verify', unboundToken, {
      path: 'unbound_mod_c', root: 'workspace', dryRun: true,
    }, { workspaceId: wsC });
    ok('unbound_key_provisions_workspace_with_receipt_and_deploys_second_mod', provisionC.status === 201
      && /^ws_[a-f0-9]{24}$/i.test(wsC) && provisionC.json?.modId === 'unbound_mod_c'
      && provisionC.json?.receipt?.status === 'committed'
      && previewC.status === 200 && previewC.json?.ok === true && previewC.json?.modId === 'unbound_mod_c',
      JSON.stringify({ status: provisionC.status, wsC, receipt: provisionC.json?.receipt?.status, previewStatus: previewC.status, previewCode: previewC.json?.code }));

    const nestedSubDir = path.join(safeWorkspace, 'unbound_mod_a', 'submod');
    fs.mkdirSync(nestedSubDir, { recursive: true });
    fs.writeFileSync(path.join(nestedSubDir, 'content.xml'), '<content id="submod" name="Nested Submod" version="100"/>');
    try {
      const nestedProvision = await req('POST', '/api/agent/workspaces', unboundToken, { path: 'unbound_mod_a/submod' }, { workspaceId: '' });
      const nestedImport = await req('POST', '/api/agent/mod-folder/import', unboundToken, { root: 'workspace', path: 'unbound_mod_a/submod' }, { workspaceId: wsA });
      const parentImportWithSub = await req('POST', '/api/agent/mod-folder/import', unboundToken, { root: 'workspace', path: 'unbound_mod_a' }, { workspaceId: wsA });
      const parentDeployWithSub = await req('POST', '/api/agent/deploy-verify', unboundToken, {
        workspace: parentImportWithSub.json?.workspace, dryRun: true,
      }, { workspaceId: wsA });
      ok('nested_mod_inside_mod_is_refused_on_provision_import_and_deploy',
        nestedProvision.status === 409 && nestedProvision.json?.code === 'NESTED_MOD_FOLDER_FORBIDDEN'
        && nestedImport.status === 409 && nestedImport.json?.code === 'NESTED_MOD_FOLDER_FORBIDDEN'
        && parentDeployWithSub.status === 409 && parentDeployWithSub.json?.code === 'NESTED_MOD_FOLDER_FORBIDDEN'
        && Array.isArray(parentDeployWithSub.json?.nestedManifests)
        && parentDeployWithSub.json.nestedManifests.includes('submod/content.xml'),
        JSON.stringify({ p: nestedProvision.json?.code, i: nestedImport.json?.code, d: parentDeployWithSub.json?.code, manifests: parentDeployWithSub.json?.nestedManifests }));
    } finally {
      fs.rmSync(nestedSubDir, { recursive: true, force: true });
    }

    const revokeUnbound = await req('POST', '/api/agent/keys/revoke', SESSION_TOKEN, { id: unboundKeyId });
    const afterRevokeList = await req('GET', '/api/agent/workspaces', unboundToken, undefined, { workspaceId: '' });
    const afterRevokeA = await req('GET', '/api/agent/workspace', unboundToken, undefined, { workspaceId: wsA });
    const afterRevokeB = await req('GET', '/api/agent/workspace', unboundToken, undefined, { workspaceId: wsB });
    const afterRevokeC = await req('GET', '/api/agent/workspace', unboundToken, undefined, { workspaceId: wsC });
    ok('revoking_unbound_key_immediately_rejects_all_workspaces', revokeUnbound.status === 200
      && afterRevokeList.status === 401 && afterRevokeA.status === 401 && afterRevokeB.status === 401 && afterRevokeC.status === 401);
  } finally {
    for (const modName of unboundMods) {
      fs.rmSync(path.join(safeWorkspace, modName), { recursive: true, force: true });
    }
  }

  // Unit 2 (#97): Bound-Apply reuses matching Preview static validation and coalesces
  // redundant immediate sourceRecheck barriers without bypassing any identity, acceptance,
  // workspace-model, or disk invalidation gate.
  const reuseMod = path.join(safeWorkspace, 'preview_reuse_mod');
  const reuseTarget = path.join(path.dirname(dryTarget), 'preview_reuse_mod');
  const reuseStaging = path.join(safeWorkspace, '.forge-builds', 'loose', 'preview_reuse_mod');
  fs.mkdirSync(path.join(reuseMod, 'md'), { recursive: true });
  fs.mkdirSync(path.join(reuseMod, 't'), { recursive: true });
  fs.writeFileSync(path.join(reuseMod, 'content.xml'),
    '<?xml version="1.0" encoding="utf-8"?>\n<content id="preview_reuse_mod" name="Preview Reuse Mod" description="Reuse fixture" author="RouteInt" version="100"/>\n');
  fs.writeFileSync(path.join(reuseMod, 't', '0001-l044.xml'),
    '<?xml version="1.0" encoding="utf-8"?>\n<language id="44"><page id="99801" title="Reuse" descr="Reuse" voice="no"><t id="1">Ok</t></page></language>\n');
  fs.writeFileSync(path.join(reuseMod, 'md', 'preview_reuse_mod.xml'), [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<mdscript name="Preview_Reuse_Mod" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="md.xsd">',
    '  <cues><cue name="Reuse_Start" instantiate="false"><conditions><event_game_loaded/></conditions><actions><set_value name="$ok" exact="true"/></actions></cue></cues>',
    '</mdscript>',
  ].join(NL));
  try {
    const reuseImport = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: 'preview_reuse_mod' });
    const reuseClientId = 'client_route_reuse_' + process.pid;
    const reuseCreated = await req('POST', '/api/agent/workspaces', SESSION_TOKEN, {
      clientId: reuseClientId, workspace: reuseImport.json?.workspace,
    }, { clientId: reuseClientId });
    const reuseWorkspaceId = String(reuseCreated.json?.workspaceId || '');
    const reuseAddress = { workspaceId: reuseWorkspaceId, clientId: reuseClientId };
    const reuseMint = await req('POST', '/api/agent/keys', SESSION_TOKEN, {
      label: 'route-int-reuse-deploy', scope: 'deploy', ttl: '1h',
    }, reuseAddress);
    const reuseKey = reuseMint.json?.token || reuseMint.json?.key;
    const reuseReq = (url, body, options) => req('POST', url, reuseKey, body, { ...options, ...reuseAddress });

    const reusePreview1 = await reuseReq('/api/agent/deploy-verify', { root: 'workspace', path: 'preview_reuse_mod', dryRun: true });
    ok('deploy_preview_validation_cache_populates_on_preview',
      reusePreview1.status === 200 && reusePreview1.json?.ok === true
      && reusePreview1.json?.timings?.validationStagesMs?.project >= 0
      && reusePreview1.json?.timings?.sourceRechecks?.count === 1,
      JSON.stringify({ status: reusePreview1.status, timings: reusePreview1.json?.timings }));

    const reuseOp1 = 'forge_op_' + crypto.randomBytes(16).toString('hex');
    const reuseApply1 = await reuseReq('/api/agent/deploy-verify', {
      root: 'workspace', path: 'preview_reuse_mod', dryRun: false,
      ...deployIdentity(reusePreview1.json || {}),
      expectedTargetFingerprint: reusePreview1.json?.targetFingerprint,
    }, { operationId: reuseOp1 });
    ok('deploy_preview_validation_reused_on_bound_apply_with_coalesced_barriers',
      reuseApply1.status === 200 && reuseApply1.json?.ok === true
      && reuseApply1.json?.timings?.validationStagesMs?.readiness === 0
      && reuseApply1.json?.timings?.validationStagesMs?.project === 0
      && reuseApply1.json?.timings?.sourceRechecks?.count === 3
      && reuseApply1.json?.workspace && Array.isArray(reuseApply1.json.workspace.nodes)
      && reuseApply1.json?.modId === reusePreview1.json?.modId
      && reuseApply1.json?.sourceHash === reusePreview1.json?.sourceHash
      && reuseApply1.json?.artifactHash === reusePreview1.json?.artifactHash
      && reuseApply1.json?.bindingHash === reusePreview1.json?.bindingHash
      && JSON.stringify(reuseApply1.json?.validation?.evidence) === JSON.stringify(reusePreview1.json?.validation?.evidence),
      JSON.stringify({ status: reuseApply1.status, timings: reuseApply1.json?.timings, code: reuseApply1.json?.code }));

    // Negative 1: editing source on disk after preview must invalidate cache & refuse stale identity.
    const beforeStaleApplyHash = regularTreeHash(reuseTarget);
    fs.writeFileSync(path.join(reuseMod, 'md', 'preview_reuse_mod.xml'), [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<mdscript name="Preview_Reuse_Mod" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="md.xsd">',
      '  <cues><cue name="Reuse_Start" instantiate="false"><conditions><event_game_loaded/></conditions><actions><set_value name="$ok" exact="2"/></actions></cue></cues>',
      '</mdscript>',
    ].join(NL));
    const staleOp = 'forge_op_' + crypto.randomBytes(16).toString('hex');
    const staleReuseApply = await reuseReq('/api/agent/deploy-verify', {
      root: 'workspace', path: 'preview_reuse_mod', dryRun: false,
      ...deployIdentity(reusePreview1.json || {}),
      expectedTargetFingerprint: reuseApply1.json?.deployedFingerprint,
    }, { operationId: staleOp });
    ok('deploy_preview_reuse_refuses_post_preview_source_edit',
      staleReuseApply.status === 409 && staleReuseApply.json?.code === 'DEPLOY_IDENTITY_MISMATCH'
      && staleReuseApply.json?.deployment?.writeAttempted === false
      && regularTreeHash(reuseTarget) === beforeStaleApplyHash,
      JSON.stringify({ status: staleReuseApply.status, code: staleReuseApply.json?.code }));

    // Negative 2: workspace model change with identical emitted files must miss cache & run fresh validation.
    const wsReimport = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: 'preview_reuse_mod' });
    const wsModelA = structuredClone(wsReimport.json?.workspace);
    wsModelA.compileSettings = { md: false, ui: false, ai: false, library: false, translations: false, patches: false };
    const wsPreviewA = await reuseReq('/api/agent/deploy-verify', { workspace: wsModelA, dryRun: true });
    const wsModelB = structuredClone(wsModelA);
    wsModelB.nodes = [{ id: 'ui_note_only', type: 'cue', x: 500, y: 200, properties: { name: 'Ignored_Model_Node' } }];
    const wsOpB = 'forge_op_' + crypto.randomBytes(16).toString('hex');
    const wsApplyB = await reuseReq('/api/agent/deploy-verify', {
      workspace: wsModelB, dryRun: false,
      ...deployIdentity(wsPreviewA.json || {}),
      expectedTargetFingerprint: wsPreviewA.json?.targetFingerprint,
    }, { operationId: wsOpB });
    ok('deploy_preview_reuse_invalidates_when_workspace_model_differs',
      wsApplyB.status === 200 && wsApplyB.json?.ok === true
      && Number(wsApplyB.json?.timings?.validationStagesMs?.readiness) > 0,
      JSON.stringify({ status: wsApplyB.status, validationStagesMs: wsApplyB.json?.timings?.validationStagesMs, code: wsApplyB.json?.code }));

    // Negative 3: unaccepted blocking preview caches static evidence safely while enforcing acceptances fresh on Apply.
    fs.writeFileSync(path.join(reuseMod, 'md', 'preview_reuse_mod.xml'), [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<mdscript name="Preview_Reuse_Mod" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="md.xsd">',
      '  <cues><cue name="Reuse_Start" instantiate="false"><conditions><event_game_loaded/></conditions><actions><set_value name="$ok" exact="true"/><signal_cue cue="this.Missing"/></actions></cue></cues>',
      '</mdscript>',
    ].join(NL));
    const acceptancePreview = await reuseReq('/api/agent/deploy-verify', { root: 'workspace', path: 'preview_reuse_mod', dryRun: true });
    const acceptReqBody = acceptancePreview.json?.acceptanceRequest?.body;
    const targetBeforeUnaccepted = regularTreeHash(reuseTarget);
    const unacceptedApply = acceptReqBody ? await reuseReq('/api/agent/deploy-verify', acceptReqBody, {
      operationId: 'forge_op_' + crypto.randomBytes(16).toString('hex'),
    }) : null;
    const targetAfterUnaccepted = regularTreeHash(reuseTarget);
    const acceptedBody = acceptReqBody ? {
      ...acceptReqBody,
      acceptances: acceptReqBody.acceptances.map(entry => ({ ...entry, reason: 'Route integration controlled acceptance fixture' })),
    } : null;
    const acceptedApply = acceptedBody ? await reuseReq('/api/agent/deploy-verify', acceptedBody, {
      operationId: 'forge_op_' + crypto.randomBytes(16).toString('hex'),
    }) : null;
    ok('deploy_preview_reuse_preserves_acceptance_gate_and_applies_on_approval',
      acceptancePreview.json?.code === 'UNACCEPTED_MOD_FINDINGS'
      && unacceptedApply?.status === 400 && targetAfterUnaccepted === targetBeforeUnaccepted
      && acceptedApply?.status === 200 && acceptedApply.json?.ok === true
      && acceptedApply.json?.timings?.validationStagesMs?.readiness === 0
      && acceptedApply.json?.timings?.validationStagesMs?.project === 0,
      JSON.stringify({ previewCode: acceptancePreview.json?.code, unacceptedStatus: unacceptedApply?.status,
        targetPreservedBeforeAcceptance: targetAfterUnaccepted === targetBeforeUnaccepted,
        acceptedStatus: acceptedApply?.status, acceptedOk: acceptedApply?.json?.ok,
        acceptedTimings: acceptedApply?.json?.timings?.validationStagesMs }));

    // Unit 4 (#97): Batched doctorEvidence acceptance verification for lua.syntax_error + negative guards.
    const doctorAcceptDupDir = path.join(path.dirname(reuseTarget), 'doctor_accept_dup');
    try {
      fs.writeFileSync(path.join(reuseMod, 'md', 'preview_reuse_mod.xml'), [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<mdscript name="Preview_Reuse_Mod" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="md.xsd">',
        '  <cues><cue name="Reuse_Start" instantiate="false"><conditions><event_game_loaded/></conditions><actions><set_value name="$ok" exact="true"/></actions></cue></cues>',
        '</mdscript>',
      ].join(NL));
      fs.mkdirSync(path.join(reuseMod, 'ui', 'addons', 'doctor_accept'), { recursive: true });
      fs.writeFileSync(path.join(reuseMod, 'ui.xml'),
        '<addon name="doctor_accept"><environment type="menus"><file name="ui/addons/doctor_accept/main.lua"/></environment></addon>\n');
      fs.writeFileSync(path.join(reuseMod, 'ui', 'addons', 'doctor_accept', 'main.lua'),
        'local function broken(\nreturn 1\n');

      const luaPreview1 = await reuseReq('/api/agent/deploy-verify', { root: 'workspace', path: 'preview_reuse_mod', dryRun: true });
      const luaReqBody1 = luaPreview1.json?.acceptanceRequest?.body;
      const luaAcceptedBody1 = luaReqBody1 ? {
        ...luaReqBody1,
        acceptances: luaReqBody1.acceptances.map(entry => ({ ...entry, reason: 'Controlled Unit 4 batch doctorEvidence approval' })),
      } : null;
      const luaApply1 = luaAcceptedBody1 ? await reuseReq('/api/agent/deploy-verify', luaAcceptedBody1, {
        operationId: 'forge_op_' + crypto.randomBytes(16).toString('hex'),
      }) : null;
      const luaDoctorCheck1 = Array.isArray(luaApply1?.json?.checklist)
        ? luaApply1.json.checklist.find(item => item.id === 'doctor')
        : null;
      ok('doctor_evidence_batch_accepts_exact_lua_syntax_finding',
        luaPreview1.json?.code === 'UNACCEPTED_MOD_FINDINGS'
        && luaApply1?.status === 200 && luaApply1.json?.ok === true
        && Array.isArray(luaApply1.json?.doctor?.accepted)
        && luaApply1.json.doctor.accepted.length >= 1
        && luaApply1.json.doctor.accepted.some(f => f.code === 'lua.syntax_error' && String(f.filePath || '').endsWith('ui/addons/doctor_accept/main.lua'))
        && Array.isArray(luaApply1.json?.doctor?.blocking) && luaApply1.json.doctor.blocking.length === 0
        && luaDoctorCheck1?.status === 'warn',
        JSON.stringify({ previewCode: luaPreview1.json?.code, status: luaApply1?.status, ok: luaApply1?.json?.ok,
          doctor: luaApply1?.json?.doctor, doctorCheck: luaDoctorCheck1 }));

      // Add a second lua.syntax_error file: partial approval must refuse without writes; full approval batches both.
      fs.writeFileSync(path.join(reuseMod, 'ui.xml'),
        '<addon name="doctor_accept"><environment type="menus"><file name="ui/addons/doctor_accept/main.lua"/><file name="ui/addons/doctor_accept/extra_unapproved.lua"/></environment></addon>\n');
      fs.writeFileSync(path.join(reuseMod, 'ui', 'addons', 'doctor_accept', 'extra_unapproved.lua'),
        'local also_broken = (\nreturn 2\n');
      const luaPreview2 = await reuseReq('/api/agent/deploy-verify', { root: 'workspace', path: 'preview_reuse_mod', dryRun: true });
      const luaReqBody2 = luaPreview2.json?.acceptanceRequest?.body;
      const targetBeforePartialLua = regularTreeHash(reuseTarget);
      const partialLuaBody = luaReqBody2 && Array.isArray(luaReqBody2.acceptances) && luaReqBody2.acceptances.length >= 2 ? {
        ...luaReqBody2,
        acceptances: luaReqBody2.acceptances.slice(0, 1).map(entry => ({ ...entry, reason: 'Approve only one of two findings' })),
      } : null;
      const partialLuaApply = partialLuaBody ? await reuseReq('/api/agent/deploy-verify', partialLuaBody, {
        operationId: 'forge_op_' + crypto.randomBytes(16).toString('hex'),
      }) : null;
      const targetAfterPartialLua = regularTreeHash(reuseTarget);
      const fullLuaBody2 = luaReqBody2 ? {
        ...luaReqBody2,
        acceptances: luaReqBody2.acceptances.map(entry => ({ ...entry, reason: 'Approve both controlled lua.syntax_error fixtures' })),
      } : null;
      const fullLuaApply2 = fullLuaBody2 ? await reuseReq('/api/agent/deploy-verify', fullLuaBody2, {
        operationId: 'forge_op_' + crypto.randomBytes(16).toString('hex'),
      }) : null;
      const dupPreview = await reuseReq('/api/agent/deploy-verify', { root: 'workspace', path: 'preview_reuse_mod', dryRun: true });
      const dupAcceptedBody = dupPreview.json?.acceptanceRequest?.body ? {
        ...dupPreview.json.acceptanceRequest.body,
        acceptances: dupPreview.json.acceptanceRequest.body.acceptances.map(entry => ({ ...entry, reason: 'Approved Lua before ext.duplicate_id check' })),
      } : null;
      const targetBeforeDup = regularTreeHash(reuseTarget);
      fs.mkdirSync(doctorAcceptDupDir, { recursive: true });
      fs.writeFileSync(path.join(doctorAcceptDupDir, 'content.xml'), '<content id="preview_reuse_mod" name="Duplicate" version="100"/>\n');
      const dupRefusal = dupAcceptedBody ? await reuseReq('/api/agent/deploy-verify', dupAcceptedBody, {
        operationId: 'forge_op_' + crypto.randomBytes(16).toString('hex'),
      }) : null;
      ok('doctor_evidence_batch_refuses_unapproved_second_finding_and_duplicate_id',
        (luaReqBody2?.acceptances?.length || 0) >= 2
        && partialLuaApply?.status === 200 && partialLuaApply.json?.ok === false
        && partialLuaApply.json?.code === 'UNACCEPTED_MOD_FINDINGS'
        && (partialLuaApply.json?.blockingFindings?.length || 0) >= 1
        && partialLuaApply.json?.deployment?.writeAttempted === false
        && targetAfterPartialLua === targetBeforePartialLua
        && fullLuaApply2?.status === 200 && fullLuaApply2.json?.ok === true
        && (fullLuaApply2.json?.doctor?.accepted?.filter(f => f.code === 'lua.syntax_error')?.length || 0) >= 2
        && fullLuaApply2.json?.doctor?.blocking?.length === 0
        && dupRefusal?.status === 409 && dupRefusal.json?.code === 'DEPLOY_DUPLICATE_EXTENSION_ID'
        && dupRefusal.json?.deployment?.writeAttempted === false
        && regularTreeHash(reuseTarget) === targetBeforeDup,
        JSON.stringify({
          preview2AcceptCount: luaReqBody2?.acceptances?.length,
          partialOk: partialLuaApply?.json?.ok,
          partialBlockingLen: partialLuaApply?.json?.blockingFindings?.length,
          partialWriteAttempted: partialLuaApply?.json?.deployment?.writeAttempted,
          partialHashEq: targetAfterPartialLua === targetBeforePartialLua,
          full2Ok: fullLuaApply2?.json?.ok,
          full2BlockingLen: fullLuaApply2?.json?.doctor?.blocking?.length,
          dupStatus: dupRefusal?.status, dupCode: dupRefusal?.json?.code,
          dupWriteAttempted: dupRefusal?.json?.deployment?.writeAttempted,
          dupHashEq: regularTreeHash(reuseTarget) === targetBeforeDup,
        }));
    } finally {
      fs.rmSync(doctorAcceptDupDir, { recursive: true, force: true });
    }

    // Unit 5 (#97/#48): compact detail mode omits bulky workspace echo while preserving identity/receipts & propagating detail in acceptances.
    const compactBadDetail = await reuseReq('/api/agent/deploy-verify', {
      root: 'workspace', path: 'preview_reuse_mod', dryRun: true, detail: 'bogus',
    });
    const compactAcceptancePreview = await reuseReq('/api/agent/deploy-verify', {
      root: 'workspace', path: 'preview_reuse_mod', dryRun: true, detail: 'compact',
    });
    fs.rmSync(path.join(reuseMod, 'ui.xml'), { force: true });
    fs.rmSync(path.join(reuseMod, 'ui'), { recursive: true, force: true });
    const compactPreview = await reuseReq('/api/agent/deploy-verify', {
      root: 'workspace', path: 'preview_reuse_mod', dryRun: true, detail: 'compact',
    });
    const compactApply = compactPreview.json?.ok ? await reuseReq('/api/agent/deploy-verify', {
      root: 'workspace', path: 'preview_reuse_mod', dryRun: false, detail: 'compact',
      ...deployIdentity(compactPreview.json || {}),
      expectedTargetFingerprint: compactPreview.json?.targetFingerprint,
    }, { operationId: 'forge_op_' + crypto.randomBytes(16).toString('hex') }) : null;
    ok('deploy_compact_detail_omits_workspace_echo_and_preserves_identity',
      compactBadDetail.status === 400 && compactBadDetail.json?.code === 'DEPLOY_INPUT_INVALID'
      && compactAcceptancePreview.json?.code === 'UNACCEPTED_MOD_FINDINGS'
      && compactAcceptancePreview.json?.acceptanceRequest?.body?.detail === 'compact'
      && compactPreview.status === 200 && compactPreview.json?.detail === 'compact'
      && compactApply?.status === 200 && compactApply.json?.ok === true
      && compactApply.json?.detail === 'compact'
      && !('workspace' in (compactApply.json || {}))
      && compactApply.json?.workspaceSummary?.modId === 'preview_reuse_mod'
      && (compactApply.json?.workspaceSummary?.nodeCount || 0) >= 1
      && compactApply.json?.modId === compactPreview.json?.modId
      && compactApply.json?.sourceHash === compactPreview.json?.sourceHash
      && compactApply.json?.artifactHash === compactPreview.json?.artifactHash
      && compactApply.json?.bindingHash === compactPreview.json?.bindingHash
      && typeof compactApply.json?.deployedFingerprint === 'string'
      && compactApply.json?.deployRecord?.status === 'committed',
      JSON.stringify({
        badStatus: compactBadDetail.status, badCode: compactBadDetail.json?.code,
        acceptDetail: compactAcceptancePreview.json?.acceptanceRequest?.body?.detail,
        applyStatus: compactApply?.status, hasWorkspace: 'workspace' in (compactApply?.json || {}),
        summary: compactApply?.json?.workspaceSummary,
      }));

    // #143 Phase 2: optional reloadGame parameter validation, dry-run preview, and honest non-false-success reporting when X4 is absent
    const reloadInvalidMode = await reuseReq('/api/agent/deploy-verify', {
      root: 'workspace', path: 'preview_reuse_mod', dryRun: true, reloadGame: 'bogus',
    });
    const reloadOrphanMarker = await reuseReq('/api/agent/deploy-verify', {
      root: 'workspace', path: 'preview_reuse_mod', dryRun: true, reloadMarker: 'ONLY_MARKER',
    });
    const reloadBadTimeout = await reuseReq('/api/agent/deploy-verify', {
      root: 'workspace', path: 'preview_reuse_mod', dryRun: true, reloadGame: 'auto', reloadTimeoutMs: 50,
    });
    const reloadDryPreview = await reuseReq('/api/agent/deploy-verify', {
      root: 'workspace', path: 'preview_reuse_mod', dryRun: true, detail: 'compact', reloadGame: 'auto', reloadMarker: 'TEST_MARKER',
    });
    fs.appendFileSync(path.join(reuseMod, 'md', 'preview_reuse_mod.xml'), '\n<!-- route test touch -->\n');
    const reloadApplyPreview = await reuseReq('/api/agent/deploy-verify', {
      root: 'workspace', path: 'preview_reuse_mod', dryRun: true, detail: 'compact', reloadGame: 'auto',
    });
    const reloadApply = reloadApplyPreview.json?.ok ? await reuseReq('/api/agent/deploy-verify', {
      root: 'workspace', path: 'preview_reuse_mod', dryRun: false, detail: 'compact',
      reloadGame: 'auto', reloadMarker: 'MISSING_LIVE_MARKER', reloadTimeoutMs: 250,
      ...deployIdentity(reloadApplyPreview.json || {}),
      expectedTargetFingerprint: reloadApplyPreview.json?.targetFingerprint,
    }, { operationId: 'forge_op_' + crypto.randomBytes(16).toString('hex') }) : null;
    ok('deploy_game_reload_validates_inputs_and_never_falsely_reports_loaded',
      reloadInvalidMode.status === 400 && reloadInvalidMode.json?.code === 'DEPLOY_INPUT_INVALID'
      && reloadOrphanMarker.status === 400 && reloadOrphanMarker.json?.code === 'DEPLOY_INPUT_INVALID'
      && reloadBadTimeout.status === 400 && reloadBadTimeout.json?.code === 'DEPLOY_INPUT_INVALID'
      && reloadDryPreview.status === 200
      && reloadDryPreview.json?.gameReload?.requestedMode === 'auto'
      && reloadDryPreview.json?.gameReload?.loaded === false
      && reloadDryPreview.json?.gameReload?.markerCheck?.expected === 'TEST_MARKER'
      && compactApply?.json?.gameReload === undefined
      && reloadApply?.status === 200
      && reloadApply?.json?.ok === true
      && reloadApply?.json?.bytesConfirmed === true
      && reloadApply?.json?.gameReload?.requestedMode === 'auto'
      && reloadApply?.json?.gameReload?.loaded === false
      && ['not-loaded', 'runtime-control-disabled'].includes(reloadApply?.json?.gameReload?.status)
      && reloadApply?.json?.gameReload?.boundTo?.artifactHash === reloadApply?.json?.artifactHash
      && Array.isArray(reloadApply?.json?.checklist)
      && reloadApply.json.checklist.some(item => item.id === 'game-reload' && item.status === 'warn'),
      JSON.stringify({
        invalid: reloadInvalidMode.status,
        orphan: reloadOrphanMarker.status,
        timeout: reloadBadTimeout.status,
        dryGameReload: reloadDryPreview.json?.gameReload,
        applyGameReload: reloadApply?.json?.gameReload,
      }));
  } finally {
    fs.rmSync(reuseMod, { recursive: true, force: true });
    fs.rmSync(reuseTarget, { recursive: true, force: true });
    fs.rmSync(reuseStaging, { recursive: true, force: true });
  }

  // --- B93 wave 3: catch what is LEGAL and does NOTHING ------------------------------------
  // #10 the exact shape that killed a subsystem for weeks while structuralErrors stayed 0:
  // a </do_else> closing a <do_elseif>. Well-formedness now runs FIRST, as an error.
  const malformed = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<mdscript name="Malformed"><cues><cue name="M"><actions>',
    '<do_if value="1"><debug_text text="a"/></do_if>',
    '<do_elseif value="2"><debug_text text="b"/></do_else>',
    '</actions></cue></cues></mdscript>',
  ].join(NL);
  const malformedCheck = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, {
    project: { id: 'malformed_probe', name: 'malformed_probe', files: [{ path: 'md/malformed.xml', kind: 'md', content: malformed }] },
    detail: 'full',
  });
  const malformedFlat = malformedCheck.json?.flat || [];
  const wfErrors = malformedFlat.filter(d => d.severity === 'error' && /wellformed/i.test(String(d.code || '')));
  ok('mismatched_tag_is_now_an_error', wfErrors.length > 0, `errors=${wfErrors.length} code=${wfErrors[0]?.code}`);
  ok('mismatched_tag_reports_a_line', /Line \d+/.test(String(wfErrors[0]?.message || '')), String(wfErrors[0]?.message || '').slice(0, 90));
  ok('malformed_project_is_not_ok', malformedCheck.json?.ok === false, `ok=${malformedCheck.json?.ok}`);
  ok('malformed_counts_as_a_structural_error', (malformedCheck.json?.summary?.structuralErrors || 0) > 0, `structuralErrors=${malformedCheck.json?.summary?.structuralErrors}`);

  // Well-formed XML must stay clean — this gate must never cry wolf.
  const cleanXml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<mdscript name="Clean"><cues><cue name="C"><actions>',
    '<do_if value="1"><debug_text text="a"/></do_if>',
    '<do_elseif value="2"><debug_text text="b"/></do_elseif>',
    '<set_value name="$x" exact="1"/>',
    '</actions></cue></cues></mdscript>',
  ].join(NL);
  const cleanCheck = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, {
    project: { id: 'clean_probe', name: 'clean_probe', files: [{ path: 'md/clean.xml', kind: 'md', content: cleanXml }] },
    detail: 'full',
  });
  ok('wellformed_xml_produces_no_wellformedness_error',
    Array.isArray(cleanCheck.json?.flat) && !cleanCheck.json.flat.some(d => /wellformed/i.test(String(d.code || ''))));

  // Kimi R2 — a deliberate last-green baseline, never the editor's most recent poll.
  const deltaBaseProject = {
    id: 'validation_delta_probe', name: 'validation_delta_probe', files: [
      { path: 'content.xml', kind: 'content', content: '<content id="validation_delta_probe" name="Validation Delta Probe" version="100"/>' },
    ],
  };
  const baselineFile = path.join(dataDir, 'validation-baselines.json');
  const baselineBytesBeforeDelta = fs.existsSync(baselineFile) ? fs.readFileSync(baselineFile, 'utf8') : '';
  const constrainedCheck = await req('POST', '/api/agent/project/validate/check', SESSION_TOKEN, {
    project: deltaBaseProject,
    recordBaseline: true,
  });
  capabilityResponses.set('project.validate', constrainedCheck);
  ok('capability_validation_adapter_forces_no_baseline_write',
    constrainedCheck.status === 200 &&
    constrainedCheck.json?.baselinePromotion === undefined &&
    (fs.existsSync(baselineFile) ? fs.readFileSync(baselineFile, 'utf8') : '') === baselineBytesBeforeDelta,
    JSON.stringify(constrainedCheck.json?.baselinePromotion));
  const deltaFirst = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { project: deltaBaseProject });
  ok('validation_delta_first_run_is_not_false_clean', deltaFirst.status === 200 && deltaFirst.json?.validationDelta?.status === 'no_baseline', JSON.stringify(deltaFirst.json?.validationDelta));
  ok('background_validation_does_not_create_baseline', (fs.existsSync(baselineFile) ? fs.readFileSync(baselineFile, 'utf8') : '') === baselineBytesBeforeDelta);
  const deltaRecord = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { project: deltaBaseProject, recordBaseline: true });
  ok('green_validation_records_baseline_explicitly', deltaRecord.status === 200 && deltaRecord.json?.baselinePromotion?.recorded === true && fs.existsSync(baselineFile), JSON.stringify(deltaRecord.json?.baselinePromotion));
  const recordedBaselineBytes = fs.readFileSync(baselineFile, 'utf8');
  const deltaDynamicProject = {
    ...deltaBaseProject,
    files: [...deltaBaseProject.files, {
      path: 'ui/main.lua', kind: 'lua',
      content: 'AddUITriggeredEvent("validation_delta_probe", "event_" .. category)',
    }],
  };
  const deltaDynamicCheck = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { project: deltaDynamicProject, detail: 'full' });
  ok('dynamic_event_validation_reports_incomplete_coverage',
    deltaDynamicCheck.status === 200 && deltaDynamicCheck.json?.ok === true
      && deltaDynamicCheck.json?.evidence?.coverage?.complete === false
      && deltaDynamicCheck.json?.flat?.some(finding => finding.code === 'lua_md.emit_verification_gap' && finding.filePath === 'ui/main.lua')
      && fs.readFileSync(baselineFile, 'utf8') === recordedBaselineBytes,
    JSON.stringify({ coverage: deltaDynamicCheck.json?.evidence?.coverage, flat: deltaDynamicCheck.json?.flat }));
  const deltaDynamicRecord = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { project: deltaDynamicProject, recordBaseline: true });
  ok('incomplete_dynamic_event_cannot_replace_last_green',
    deltaDynamicRecord.status === 409 && deltaDynamicRecord.json?.ok === false
      && deltaDynamicRecord.json?.code === 'VALIDATION_BASELINE_RECORD_FAILED'
      && deltaDynamicRecord.json?.baselinePromotion?.recorded === false
      && deltaDynamicRecord.json?.evidence?.coverage?.complete === false
      && fs.readFileSync(baselineFile, 'utf8') === recordedBaselineBytes,
    JSON.stringify({ status: deltaDynamicRecord.status, code: deltaDynamicRecord.json?.code, promotion: deltaDynamicRecord.json?.baselinePromotion }));
  ok('default_validation_keeps_identity_and_counts_without_full_report',
    deltaDynamicRecord.json?.detail === 'summary'
      && /^[a-f0-9]{64}$/.test(deltaDynamicRecord.json?.resultId || '')
      && deltaDynamicRecord.json?.resultId === deltaDynamicCheck.json?.resultId
      && deltaDynamicRecord.json?.sourceHashScope === 'project-validation-inputs-v1'
      && deltaDynamicRecord.json?.counts?.checkUnavailable > 0
      && deltaDynamicRecord.json?.flat === undefined && deltaDynamicRecord.json?.evidence?.coverage?.gaps === undefined,
    JSON.stringify({ detail: deltaDynamicRecord.json?.detail, counts: deltaDynamicRecord.json?.counts }));
  const deltaLuaWarningProject = {
    ...deltaBaseProject,
    files: [...deltaBaseProject.files, { path: 'scripts/path_warning.lua', kind: 'lua',
      content: 'package.path = package.path .. ";extensions/?.lua"\n' }],
  };
  const incompleteWarning = await req('POST', '/api/agent/project/validate', SESSION_TOKEN,
    { project: deltaLuaWarningProject, detail: 'full', recordBaseline: true });
  ok('unregistered_lua_warning_reports_gap_without_promoting_baseline', incompleteWarning.status === 409
    && incompleteWarning.json?.ok === false && incompleteWarning.json?.code === 'VALIDATION_BASELINE_RECORD_FAILED'
    && incompleteWarning.json?.evidence?.coverage?.complete === false
    && incompleteWarning.json?.evidence?.coverage?.gaps?.some(gap => gap.check === 'lua.runtime_scope_unverified')
    && incompleteWarning.json?.validationDelta?.newWarnings?.some(finding => finding.code === 'lua.broad_package_path')
    && incompleteWarning.json?.baselinePromotion?.recorded === false
    && fs.readFileSync(baselineFile, 'utf8') === recordedBaselineBytes,
    JSON.stringify({ coverage: incompleteWarning.json?.evidence?.coverage, promotion: incompleteWarning.json?.baselinePromotion }));
  // A missing translation is fully static: both actual language inventories are
  // supplied, with no unregistered Lua runtime implied by the positive fixture.
  const deltaWarningProject = {
    ...deltaBaseProject,
    files: [...deltaBaseProject.files,
      { path: 't/0001-L044.xml', kind: 't', content: '<language id="44"><page id="20201"><t id="1">a</t><t id="2">b</t></page></language>' },
      { path: 't/0001-L049.xml', kind: 't', content: '<language id="49"><page id="20201"><t id="1">a</t></page></language>' }],
  };
  const deltaAdded = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { project: deltaWarningProject, detail: 'full' });
  ok('validation_delta_reports_new_warning',
    deltaAdded.status === 200 && deltaAdded.json?.ok === true
      && deltaAdded.json?.evidence?.coverage?.complete === true
      && deltaAdded.json?.validationDelta?.counts?.new > 0
      && deltaAdded.json?.validationDelta?.newWarnings?.some(finding => finding.code === 'tfile.incomplete_translation' && finding.filePath === 't/ (language 49)' && finding.sourceRef === 'page 20201'),
    JSON.stringify({ coverage: deltaAdded.json?.evidence?.coverage, delta: deltaAdded.json?.validationDelta }));
  ok('comparison_only_validation_preserves_baseline', fs.readFileSync(baselineFile, 'utf8') === recordedBaselineBytes);
  const deltaWarningRecord = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { project: deltaWarningProject, recordBaseline: true });
  ok('changed_green_warning_set_can_be_accepted_deliberately',
    deltaWarningRecord.status === 200 && deltaWarningRecord.json?.ok === true
      && deltaWarningRecord.json?.evidence?.coverage?.complete === true
      && deltaWarningRecord.json?.baselinePromotion?.recorded === true,
    JSON.stringify(deltaWarningRecord.json?.baselinePromotion));
  const warningBaselineBytes = fs.readFileSync(baselineFile, 'utf8');
  const deltaUnchanged = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { project: deltaWarningProject, detail: 'full' });
  ok('validation_delta_consecutive_unchanged_run_keeps_warning_identities',
    deltaUnchanged.status === 200 && deltaUnchanged.json?.ok === true
      && deltaUnchanged.json?.validationDelta?.status === 'compared'
      && deltaUnchanged.json?.validationDelta?.counts?.current > 0
      && deltaUnchanged.json?.validationDelta?.counts?.baseline === deltaUnchanged.json?.validationDelta?.counts?.current
      && deltaUnchanged.json?.validationDelta?.counts?.new === 0
      && deltaUnchanged.json?.validationDelta?.counts?.resolved === 0
      && deltaUnchanged.json?.validationDelta?.counts?.unchanged === deltaUnchanged.json?.validationDelta?.counts?.current
      && deltaUnchanged.json?.validationDelta?.newWarnings?.length === 0
      && deltaUnchanged.json?.validationDelta?.resolvedWarnings?.length === 0
      && deltaUnchanged.json?.resultId === deltaWarningRecord.json?.resultId
      && fs.readFileSync(baselineFile, 'utf8') === warningBaselineBytes,
    JSON.stringify({ delta: deltaUnchanged.json?.validationDelta, resultIdMatch: deltaUnchanged.json?.resultId === deltaWarningRecord.json?.resultId }));
  const stabilityProbeProject = {
    id: 'validation_delta_stability_probe',
    name: 'validation_delta_stability_probe',
    files: [
      { path: 'content.xml', kind: 'content', content: '<content id="validation_delta_stability_probe" name="Validation Delta Stability Probe" version="100"/>' },
      { path: 't/0001-L044.xml', kind: 't', content: '<language id="44"><page id="20201"><t id="1">a</t><t id="2">b</t></page><page id="20202"><t id="1">c</t><t id="2">d</t></page></language>' },
      { path: 't/0001-L049.xml', kind: 't', content: '<language id="49"><page id="20201"><t id="1">a</t></page><page id="20202"><t id="1">c</t></page></language>' },
      { path: 't/0001-L033.xml', kind: 't', content: '<language id="33"><page id="20201"><t id="1">a</t></page></language>' },
    ],
  };
  const stabilityRecord = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { project: stabilityProbeProject, recordBaseline: true });
  const stabilityRepeat = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { project: stabilityProbeProject, detail: 'full' });
  ok('validation_delta_multi_warning_consecutive_runs_zero_churn',
    stabilityRecord.status === 200
      && stabilityRecord.json?.baselinePromotion?.recorded === true
      && stabilityRepeat.status === 200
      && stabilityRepeat.json?.validationDelta?.status === 'compared'
      && stabilityRepeat.json?.validationDelta?.counts?.current >= 3
      && stabilityRepeat.json?.validationDelta?.counts?.baseline === stabilityRepeat.json?.validationDelta?.counts?.current
      && stabilityRepeat.json?.validationDelta?.counts?.new === 0
      && stabilityRepeat.json?.validationDelta?.counts?.resolved === 0
      && stabilityRepeat.json?.validationDelta?.counts?.unchanged === stabilityRepeat.json?.validationDelta?.counts?.current
      && stabilityRepeat.json?.validationDelta?.newWarnings?.length === 0
      && stabilityRepeat.json?.validationDelta?.resolvedWarnings?.length === 0
      && stabilityRepeat.json?.resultId === stabilityRecord.json?.resultId,
    JSON.stringify({ record: stabilityRecord.json?.baselinePromotion, delta: stabilityRepeat.json?.validationDelta }));
  const deltaResolved = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { project: deltaBaseProject, detail: 'full' });
  ok('validation_delta_reports_resolved_warning',
    deltaResolved.status === 200 && deltaResolved.json?.validationDelta?.counts?.resolved > 0
      && deltaResolved.json?.validationDelta?.resolvedWarnings?.some(finding => finding.code === 'tfile.incomplete_translation' && finding.filePath === 't/ (language 49)' && finding.sourceRef === 'page 20201'),
    JSON.stringify(deltaResolved.json?.validationDelta));
  const beforeFailedPromotion = fs.readFileSync(baselineFile, 'utf8');
  const rejectedPromotion = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, {
    project: { id: 'validation_delta_probe', name: 'validation_delta_probe', files: [{ path: 'md/broken.xml', kind: 'md', content: '<mdscript><cues></mdscript>' }] },
    recordBaseline: true,
  });
  ok('erroring_validation_cannot_replace_last_green', rejectedPromotion.status === 200 && rejectedPromotion.json?.ok === false && rejectedPromotion.json?.baselinePromotion?.recorded === false && fs.readFileSync(baselineFile, 'utf8') === beforeFailedPromotion, JSON.stringify(rejectedPromotion.json?.baselinePromotion));
  const otherModDelta = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { project: { ...deltaBaseProject, id: 'validation_delta_other', name: 'validation_delta_other' } });
  ok('validation_baselines_are_isolated_per_mod', otherModDelta.json?.validationDelta?.status === 'no_baseline', JSON.stringify(otherModDelta.json?.validationDelta));
  const validBaselineBytes = fs.readFileSync(baselineFile, 'utf8');
  fs.writeFileSync(baselineFile, '{corrupt', 'utf8');
  const corruptBaseline = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { project: deltaBaseProject });
  ok('corrupt_baseline_is_unavailable_not_clean', corruptBaseline.status === 200 && corruptBaseline.json?.validationDelta?.status === 'unavailable', JSON.stringify(corruptBaseline.json?.validationDelta));
  const corruptPromotion = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, { project: deltaBaseProject, recordBaseline: true });
  ok('corrupt_baseline_refuses_silent_overwrite', corruptPromotion.status === 409 && corruptPromotion.json?.code === 'VALIDATION_BASELINE_RECORD_FAILED' && fs.readFileSync(baselineFile, 'utf8') === '{corrupt', `status=${corruptPromotion.status}`);
  fs.writeFileSync(baselineFile, validBaselineBytes, 'utf8');

  // #8 one expression, no 34-file payload.
  const exprBad = await req('POST', '/api/agent/check-expression', SESSION_TOKEN, { expression: '$faction.noexist' });
  ok('check_expression_endpoint_exists', exprBad.status === 200 || exprBad.status === 503, `status=${exprBad.status}`);
  if (exprBad.status === 200) {
    ok('check_expression_flags_an_unknown_property', exprBad.json?.legal === false && (exprBad.json?.problems || []).length > 0, JSON.stringify(exprBad.json?.problems?.[0]?.segment));
    ok('check_expression_explains_the_silent_failure', /null/i.test(String(exprBad.json?.note || '')), String(exprBad.json?.note || '').slice(0, 70));
    const exprGood = await req('POST', '/api/agent/check-expression', SESSION_TOKEN, { expression: '$faction.id' });
    ok('check_expression_passes_a_real_property', exprGood.json?.legal === true, JSON.stringify(exprGood.json?.problems));
  } else {
    ok('check_expression_flags_an_unknown_property', true, 'no scriptproperties index in this fixture — endpoint reported 503 honestly');
    ok('check_expression_explains_the_silent_failure', true, 'skipped with the honest 503');
    ok('check_expression_passes_a_real_property', true, 'skipped with the honest 503');
  }
  const exprEmpty = await req('POST', '/api/agent/check-expression', SESSION_TOKEN, {});
  ok('check_expression_rejects_an_empty_request', exprEmpty.status === 400 && exprEmpty.json?.code === 'MISSING_EXPRESSION', `status=${exprEmpty.status}`);

  // --- B81: reads and writes must name the same root ---------------------------------------
  // The original hazard: fs/read served the DEPLOYMENT while fs/write targeted the WORKSPACE, so a
  // read-modify-write chain read stale bytes and clobbered newer ones.
  const bothName = 'both_roots_probe.xml';
  fs.writeFileSync(path.join(safeWorkspace, bothName), '<workspace-copy/>');
  fs.writeFileSync(path.join(liveExtensions, bothName), '<deployed-copy/>');
  const readDefault = await req('GET', `/api/fs/read?path=${bothName}`, SESSION_TOKEN);
  ok('fs_read_defaults_to_workspace', readDefault.json?.content === '<workspace-copy/>' && readDefault.json?.root === 'workspace', `root=${readDefault.json?.root}`);
  const readDeployed = await req('GET', `/api/fs/read?root=deployment&path=${bothName}`, SESSION_TOKEN);
  ok('fs_read_deployment_alias_works', readDeployed.json?.content === '<deployed-copy/>' && readDeployed.json?.root === 'filesystem', `root=${readDeployed.json?.root}`);
  const readFilesystem = await req('GET', `/api/fs/read?root=filesystem&path=${bothName}`, SESSION_TOKEN);
  ok('fs_read_filesystem_matches_the_ui_callers', readFilesystem.json?.content === '<deployed-copy/>');
  ok('fs_read_reports_which_root_served_it', typeof readDefault.json?.absolutePath === 'string' && readDefault.json.absolutePath.includes('X4ForgeMods'));

  // The read/write pair must now agree, which is the whole point of the fix.
  const refusedDeployedHash = await req('POST', '/api/fs/write', SESSION_TOKEN, {
    path: bothName, content: '<wrong-root/>', expectedSha256: readDeployed.json?.sha256,
  });
  ok('fs_write_refuses_a_different_deployed_hash', refusedDeployedHash.status === 409 && refusedDeployedHash.json?.code === 'FILE_CHANGED'
    && fs.readFileSync(path.join(safeWorkspace, bothName), 'utf8') === '<workspace-copy/>');
  const guardedWrite = await req('POST', '/api/fs/write', SESSION_TOKEN, {
    path: bothName, content: '<patched-once/>', expectedSha256: readDefault.json?.sha256,
  });
  const readBack = await req('GET', `/api/fs/read?path=${bothName}`, SESSION_TOKEN);
  ok('read_modify_write_operates_on_one_root', readBack.json?.content === '<patched-once/>', String(readBack.json?.content));
  ok('fs_write_evidence_matches_workspace_reread', guardedWrite.status === 200 && guardedWrite.json?.written?.byteExact === true
    && guardedWrite.json.written.root === 'workspace' && guardedWrite.json.written.absolutePath === readBack.json?.absolutePath
    && guardedWrite.json.written.sha256 === readBack.json?.sha256);
  ok('deployed_copy_was_not_touched_by_the_write', fs.readFileSync(path.join(liveExtensions, bothName), 'utf8') === '<deployed-copy/>');

  const malformedBytes = Buffer.from([0xff, 0xfe, 0xc3, 0xa9]);
  fs.writeFileSync(path.join(safeWorkspace, 'raw_bytes_probe.txt'), malformedBytes);
  const readRaw = await req('GET', '/api/fs/read?root=workspace&path=raw_bytes_probe.txt', SESSION_TOKEN);
  ok('fs_read_hashes_and_counts_original_bytes', readRaw.status === 200 && readRaw.json?.content === malformedBytes.toString('utf8')
    && readRaw.json.bytes === malformedBytes.length && readRaw.json.sha256 === crypto.createHash('sha256').update(malformedBytes).digest('hex'));

  // No silent fallthrough: a workspace-only file must NOT be served from the deployment root.
  fs.writeFileSync(path.join(safeWorkspace, 'workspace_only_probe.xml'), '<only-in-workspace/>');
  const missIn = await req('GET', '/api/fs/read?root=filesystem&path=workspace_only_probe.xml', SESSION_TOKEN);
  ok('missing_in_requested_root_is_404_not_a_substitute', missIn.status === 404 && missIn.json?.code === 'FILE_NOT_FOUND_IN_ROOT', `status=${missIn.status}`);
  ok('404_names_the_root_that_does_have_it', missIn.json?.alsoIn === 'workspace' && /root=workspace/.test(String(missIn.json?.error || '')), String(missIn.json?.error || '').slice(0, 100));
  const badRoot = await req('GET', '/api/fs/read?root=nonsense&path=x.xml', SESSION_TOKEN);
  ok('fs_read_rejects_an_invalid_root', badRoot.status === 400 && badRoot.json?.code === 'INVALID_ROOT', `status=${badRoot.status}`);
  const readTraversal = await req('GET', '/api/fs/read?root=workspace&path=../outside.xml', SESSION_TOKEN);
  ok('fs_read_traversal_still_rejected', readTraversal.status === 403, `status=${readTraversal.status}`);

  // --- B88: judge the bytes before they land ------------------------------------------------
  const badXml = '<mdscript name="B88"><cues><cue name="C"><actions><do_if value="1"/></do_else></actions></cue></cues></mdscript>';
  const lenientWrite = await req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'md/b88_probe.xml', content: badXml });
  ok('write_reports_validation_findings', lenientWrite.status === 200 && (lenientWrite.json?.validation?.findings || []).length > 0, `findings=${(lenientWrite.json?.validation?.findings || []).length}`);
  ok('write_names_which_checks_ran', (lenientWrite.json?.validation?.ran || []).includes('xml-wellformed'), JSON.stringify(lenientWrite.json?.validation?.ran));
  ok('lenient_write_still_writes_by_default', fs.existsSync(path.join(safeWorkspace, 'md', 'b88_probe.xml')));

  fs.rmSync(path.join(safeWorkspace, 'md', 'b88_probe.xml'), { force: true });
  const strictWrite = await req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'md/b88_probe.xml', content: badXml, strict: true });
  ok('strict_write_is_refused', strictWrite.status === 422 && strictWrite.json?.code === 'REJECTED_BY_STRICT_VALIDATION', `status=${strictWrite.status}`);
  ok('strict_refusal_wrote_zero_bytes', !fs.existsSync(path.join(safeWorkspace, 'md', 'b88_probe.xml')));

  const goodWrite = await req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'md/b88_clean.xml', content: '<mdscript name="Clean"><cues/></mdscript>', strict: true });
  ok('strict_write_accepts_clean_content', goodWrite.status === 200 && goodWrite.json?.validation?.ok === true, `status=${goodWrite.status}`);
  const luaBody = ['local M = {}', 'return M'].join(NL);
  const luaWrite = await req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'ui/probe.lua', content: luaBody, strict: true });
  ok('non_xml_writes_are_unaffected', luaWrite.status === 200 && (luaWrite.json?.validation?.ran || []).length === 0, JSON.stringify(luaWrite.json?.validation?.ran));
  const refusedWrite = await req('POST', '/api/fs/write', SESSION_TOKEN, {
    path: 'ui/probe.lua/child.txt', content: 'private attempted write',
  });
  const writeFailure = refusedWrite.json?.writeFailure;
  ok('workspace_write_io_failure_reports_sanitized_phase_and_observation',
    refusedWrite.status === 500 && refusedWrite.json?.code === 'WORKSPACE_FILE_WRITE_FAILED'
      && /^[a-f0-9-]{36}$/.test(writeFailure?.requestId)
      && refusedWrite.headers?.['x-forge-write-request-id'] === writeFailure?.requestId
      && writeFailure?.stage === 'replace'
      && ['unknown', 'target-absent'].includes(writeFailure?.outcome)
      && writeFailure?.requestedSha256 === crypto.createHash('sha256').update('private attempted write').digest('hex')
      && !refusedWrite.json?.sourceOperation && !JSON.stringify(refusedWrite.json).includes('probe.lua')
      && !JSON.stringify(refusedWrite.json).includes('private attempted write')
      && fs.readFileSync(path.join(safeWorkspace, 'ui/probe.lua'), 'utf8') === luaBody);

  // #68 (FF-29): /api/agent/files/write parity, X-Forge-Write-Request-Id header, readback-before-retry, and explicit recovery
  const handoffBefore = 'batch 103 handoff '.repeat(494) + '##########'; // 8,902 bytes
  const handoffBeforeSha = crypto.createHash('sha256').update(handoffBefore, 'utf8').digest('hex');
  const handoffSeed = await req('POST', '/api/agent/files/write', SESSION_TOKEN, {
    path: 'SESSION-HANDOFF.md', content: handoffBefore, expectedSha256: null, strict: false,
  });
  ok('handoff_seed_write_commits_8902_bytes',
    handoffSeed.status === 200 && handoffSeed.json?.written?.bytes === 8902 && handoffSeed.json?.written?.sha256 === handoffBeforeSha);
  const handoffAttempted = 'batch 104 handoff '.repeat(568) + '#######'; // 10,231 bytes
  const handoffAttemptedSha = crypto.createHash('sha256').update(handoffAttempted, 'utf8').digest('hex');
  const agentRefusedWrite = await req('POST', '/api/agent/files/write', SESSION_TOKEN, {
    path: 'SESSION-HANDOFF.md/child.md', content: handoffAttempted, expectedSha256: null, strict: false,
  });
  const agentWriteFailure = agentRefusedWrite.json?.writeFailure;
  const handoffReadback = await req('GET', `/api/fs/read?root=workspace&path=${encodeURIComponent('SESSION-HANDOFF.md')}`, SESSION_TOKEN);
  const handoffRecovered = await req('POST', '/api/agent/files/write', SESSION_TOKEN, {
    path: 'SESSION-HANDOFF.md', content: handoffAttempted, expectedSha256: handoffReadback.json?.sha256, strict: false,
  });
  ok('agent_files_write_io_failure_correlates_request_id_preserves_prior_bytes_and_recovers_after_readback',
    agentRefusedWrite.status === 500
      && agentRefusedWrite.json?.code === 'WORKSPACE_FILE_WRITE_FAILED'
      && Array.isArray(agentRefusedWrite.json?.failedStages) && agentRefusedWrite.json.failedStages[0] === 'replace'
      && /^[a-f0-9-]{36}$/.test(agentWriteFailure?.requestId)
      && agentRefusedWrite.headers?.['x-forge-write-request-id'] === agentWriteFailure?.requestId
      && agentWriteFailure?.requestedSha256 === handoffAttemptedSha
      && !JSON.stringify(agentRefusedWrite.json).includes('SESSION-HANDOFF.md')
      && !JSON.stringify(agentRefusedWrite.json).includes('batch 104 handoff')
      && handoffReadback.status === 200 && handoffReadback.json?.bytes === 8902 && handoffReadback.json?.sha256 === handoffBeforeSha
      && handoffRecovered.status === 200 && handoffRecovered.json?.written?.bytes === 10231 && handoffRecovered.json?.written?.sha256 === handoffAttemptedSha);

  // --- B86: agent action ledger ----------------------------------------------------------
  // The load-bearing property is that payloads are never inlined: a ~295 KB write must produce
  // a small row, and the history must stay proportionate to CHANGES, not payload size.
  const histBefore = await req('GET', '/api/agent/history', SESSION_TOKEN);
  const histBeforeCount = (histBefore.json?.rows || []).length;
  ok('history_endpoint_serves_rows', histBefore.status === 200 && Array.isArray(histBefore.json?.rows), `status=${histBefore.status}`);
  ok('history_states_it_is_not_version_control', /not version control/i.test(String(histBefore.json?.note || '')), histBefore.json?.note);

  await req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'ledger_probe.xml', content: 'line1\nline2\nline3\n' });
  const afterFirstWrite = await req('GET', '/api/agent/history', SESSION_TOKEN);
  ok('one_entry_per_mutating_call', (afterFirstWrite.json?.rows || []).length === histBeforeCount + 1,
    `${histBeforeCount} -> ${(afterFirstWrite.json?.rows || []).length}`);
  const firstRow = (afterFirstWrite.json?.rows || [])[0];
  ok('edit_row_title_is_human_readable',
    typeof firstRow?.title === 'string' && firstRow.title.startsWith('Edited') && !firstRow.title.includes('{') && !firstRow.title.includes('\n'),
    firstRow?.title);
  ok('edit_row_attributes_the_actor', firstRow?.agent?.kind === 'studio', JSON.stringify(firstRow?.agent));

  // GETs and reference reads must not spam the ledger.
  const rowsBeforeReads = (afterFirstWrite.json?.rows || []).length;
  await req('GET', '/api/reference/factions', SESSION_TOKEN);
  await req('GET', '/api/agent/schema', SESSION_TOKEN);
  const afterReads = await req('GET', '/api/agent/history', SESSION_TOKEN);
  ok('read_only_calls_do_not_spam_the_ledger', (afterReads.json?.rows || []).length === rowsBeforeReads,
    `${rowsBeforeReads} -> ${(afterReads.json?.rows || []).length}`);

  // The 295 KB proof, against real bytes on disk.
  const bigContent = 'local M = {}\n'.repeat(24_000);
  const historyDirPath = path.join(dataDir, 'history');
  const dirBytes = (dir) => {
    let total = 0;
    const walk = (d) => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full); else total += fs.statSync(full).size;
      }
    };
    walk(dir);
    return total;
  };
  await req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'big_probe.lua', content: bigContent });
  const afterBig = await req('GET', '/api/agent/history', SESSION_TOKEN);
  const bigRow = (afterBig.json?.rows || [])[0];
  const bigRowBytes = Buffer.byteLength(JSON.stringify(bigRow), 'utf8');
  ok('large_write_produces_a_small_row', bigRowBytes < 1024, `row=${bigRowBytes}B for a ${bigContent.length}B payload`);
  ok('large_write_row_carries_no_payload', !JSON.stringify(bigRow).includes('local M = {}'), 'payload absent from row');

  const bytesAfterBig = dirBytes(historyDirPath);
  await req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'big_probe.lua', content: bigContent });
  const bytesAfterRewrite = dirBytes(historyDirPath);
  ok('rewriting_identical_content_barely_grows_history', bytesAfterRewrite - bytesAfterBig < 2048,
    `+${bytesAfterRewrite - bytesAfterBig}B for a repeated ${bigContent.length}B payload`);

  // Revert round-trip: restores previous bytes THROUGH the guarded write path, and is itself an entry.
  await req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'revert_probe.xml', content: 'original\n' });
  await req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'revert_probe.xml', content: 'replaced\n' });
  const beforeRevert = await req('GET', '/api/agent/history?file=revert_probe.xml', SESSION_TOKEN);
  const replacedRow = (beforeRevert.json?.rows || [])[0];
  ok('edit_over_existing_file_is_revertible', replacedRow?.revertible === true, `revertible=${replacedRow?.revertible}`);
  const revertRes = await req('POST', `/api/agent/history/${replacedRow?.id}/revert`, SESSION_TOKEN, {});
  ok('revert_succeeds', revertRes.status === 200 && revertRes.json?.ok === true, `status=${revertRes.status}`);
  ok('revert_restored_previous_bytes', fs.readFileSync(path.join(safeWorkspace, 'revert_probe.xml'), 'utf8') === 'original\n');
  const afterRevert = await req('GET', '/api/agent/history', SESSION_TOKEN);
  const revertRow = (afterRevert.json?.rows || [])[0];
  ok('revert_is_itself_a_ledger_entry', revertRow?.kind === 'revert' && revertRow?.revertOf === replacedRow?.id, `kind=${revertRow?.kind}`);
  ok('revert_row_title_names_what_it_undid', /^Reverted/.test(String(revertRow?.title || '')), revertRow?.title);

  // A brand-new file has no previous content, so it must NOT claim to be revertible.
  await req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'brand_new_probe.xml', content: 'fresh\n' });
  const afterFresh = await req('GET', '/api/agent/history', SESSION_TOKEN);
  ok('first_write_of_a_new_file_is_not_revertible', (afterFresh.json?.rows || [])[0]?.revertible === false);
  const badRevert = await req('POST', `/api/agent/history/${(afterFresh.json?.rows || [])[0]?.id}/revert`, SESSION_TOKEN, {});
  ok('non_revertible_entry_refuses_revert', badRevert.status === 409 && badRevert.json?.code === 'NOT_REVERTIBLE', `status=${badRevert.status}`);

  // Raw payloads are behind an explicit fetch, not in the row.
  const raw = await req('GET', `/api/agent/history/${replacedRow?.id}/raw?which=before`, SESSION_TOKEN);
  ok('raw_payload_available_on_demand', raw.status === 200 && raw.json?.content === 'original\n', `status=${raw.status}`);

  // No key material may ever reach disk.
  const ledgerText = fs.existsSync(path.join(historyDirPath, 'ledger.jsonl')) ? fs.readFileSync(path.join(historyDirPath, 'ledger.jsonl'), 'utf8') : '';
  ok('ledger_file_contains_no_key_material', !!ledgerText && !ledgerText.includes('x4fk_') && !ledgerText.includes(SESSION_TOKEN));

  // A REAL ledger fault (blob dir replaced by a file) must not disturb the underlying write.
  const blobDirPath = path.join(historyDirPath, 'blobs');
  fs.rmSync(blobDirPath, { recursive: true, force: true });
  fs.writeFileSync(blobDirPath, 'not a directory');
  const duringFault = await req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'fault_probe.xml', content: 'still written\n' });
  ok('ledger_failure_never_breaks_the_operation',
    duringFault.status === 200 && fs.readFileSync(path.join(safeWorkspace, 'fault_probe.xml'), 'utf8') === 'still written\n',
    `status=${duringFault.status}`);
  fs.rmSync(blobDirPath, { force: true });

  // --- dual project roots: independent discovery + collision-safe preview/import ---
  const writeFixtureMod = (root, name, displayName, marker) => {
    const folder = path.join(root, name);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'content.xml'), `<?xml version="1.0"?><content id="${name}_${marker}" name="${displayName}" version="100"/>`);
    fs.writeFileSync(path.join(folder, `${marker}.arbitrary`), marker);
    return folder;
  };
  const collisionName = 'root_collision_mod';
  const workspaceCollision = writeFixtureMod(safeWorkspace, collisionName, 'Workspace Collision', 'workspace');
  const filesystemCollision = writeFixtureMod(liveExtensions, collisionName, 'Filesystem Collision', 'filesystem');
  fs.mkdirSync(path.join(filesystemCollision, 'nested', 'deeper'), { recursive: true });
  fs.writeFileSync(path.join(filesystemCollision, 'nested', 'visible.txt'), 'visible');
  fs.writeFileSync(path.join(filesystemCollision, 'nested', 'deeper', 'lazy.txt'), 'lazy');
  writeFixtureMod(safeWorkspace, 'workspace_only_mod', 'Workspace Only', 'workspace-only');
  writeFixtureMod(liveExtensions, 'filesystem_only_mod', 'Filesystem Only', 'filesystem-only');

  const workspaceTree = await req('GET', '/api/fs/list?root=workspace', SESSION_TOKEN);
  const filesystemTree = await req('GET', '/api/fs/list?root=filesystem', SESSION_TOKEN);
  const workspaceTreeText = JSON.stringify(workspaceTree.json || []);
  const filesystemTreeText = JSON.stringify(filesystemTree.json || []);
  ok('project_list_workspace_scans_only_workspace_root', workspaceTree.status === 200 && workspaceTreeText.includes('workspace_only_mod') && !workspaceTreeText.includes('filesystem_only_mod'));
  ok('project_list_filesystem_scans_only_filesystem_root', filesystemTree.status === 200 && filesystemTreeText.includes('filesystem_only_mod') && !filesystemTreeText.includes('workspace_only_mod'));
  const legacyTree = await req('GET', '/api/fs/list', SESSION_TOKEN);
  const legacyTreeText = JSON.stringify(legacyTree.json || []);
  ok('project_list_legacy_filesystem_first_behavior_preserved', legacyTree.status === 200 && Array.isArray(legacyTree.json) && legacyTreeText.includes('filesystem_only_mod') && !legacyTreeText.includes('workspace_only_mod'));
  const invalidProjectRoot = await req('GET', '/api/fs/list?root=elsewhere', SESSION_TOKEN);
  ok('project_list_invalid_root_rejected', invalidProjectRoot.status === 400, `status=${invalidProjectRoot.status}`);

  const shallowWorkspaceRoot = await req('GET', '/api/fs/list?root=workspace&depth=1', SESSION_TOKEN);
  const shallowWorkspaceCollision = shallowWorkspaceRoot.json?.find?.(entry => entry.path === collisionName);
  ok('project_list_shallow_root_reports_mod_metadata_without_recursive_children', shallowWorkspaceRoot.status === 200
    && shallowWorkspaceCollision?.kind === 'directory'
    && shallowWorkspaceCollision?.hasContent === true
    && shallowWorkspaceCollision?.children === undefined,
  `entry=${JSON.stringify(shallowWorkspaceCollision)}`);
  const shallowFilesystemMod = await req('GET', `/api/fs/list?root=filesystem&depth=1&path=${encodeURIComponent(collisionName)}`, SESSION_TOKEN);
  const shallowNested = shallowFilesystemMod.json?.find?.(entry => entry.path === `${collisionName}/nested`);
  ok('project_list_shallow_mod_returns_immediate_children_only', shallowFilesystemMod.status === 200
    && shallowFilesystemMod.json?.some?.(entry => entry.path === `${collisionName}/content.xml`)
    && shallowNested?.kind === 'directory'
    && shallowNested?.hasChildren === true
    && shallowNested?.children === undefined
    && !JSON.stringify(shallowFilesystemMod.json).includes('lazy.txt'),
  `tree=${JSON.stringify(shallowFilesystemMod.json)}`);
  const shallowNestedChildren = await req('GET', `/api/fs/list?root=filesystem&depth=1&path=${encodeURIComponent(`${collisionName}/nested`)}`, SESSION_TOKEN);
  ok('project_list_shallow_nested_expansion_returns_next_level', shallowNestedChildren.status === 200
    && shallowNestedChildren.json?.some?.(entry => entry.path === `${collisionName}/nested/visible.txt`)
    && shallowNestedChildren.json?.some?.(entry => entry.path === `${collisionName}/nested/deeper`)
    && !JSON.stringify(shallowNestedChildren.json).includes('lazy.txt'),
  `tree=${JSON.stringify(shallowNestedChildren.json)}`);
  const shallowTraversal = await req('GET', `/api/fs/list?root=filesystem&depth=1&path=${encodeURIComponent('../outside')}`, SESSION_TOKEN);
  ok('project_list_shallow_traversal_rejected', shallowTraversal.status === 403, `status=${shallowTraversal.status}`);
  const shallowMissing = await req('GET', `/api/fs/list?root=filesystem&depth=1&path=${encodeURIComponent('missing-folder')}`, SESSION_TOKEN);
  ok('project_list_shallow_missing_directory_is_specific', shallowMissing.status === 404, `status=${shallowMissing.status}`);
  const shallowHidden = await req('GET', `/api/fs/list?root=filesystem&depth=1&path=${encodeURIComponent('.git')}`, SESSION_TOKEN);
  ok('project_list_shallow_hidden_development_path_rejected', shallowHidden.status === 403, `status=${shallowHidden.status}`);
  const shallowFile = await req('GET', `/api/fs/list?root=filesystem&depth=1&path=${encodeURIComponent(`${collisionName}/content.xml`)}`, SESSION_TOKEN);
  ok('project_list_shallow_file_path_rejected_as_not_directory', shallowFile.status === 400, `status=${shallowFile.status}`);
  const invalidDepth = await req('GET', '/api/fs/list?root=filesystem&depth=2', SESSION_TOKEN);
  ok('project_list_unsupported_depth_rejected', invalidDepth.status === 400, `status=${invalidDepth.status}`);

  const filesystemPreview = await req('POST', '/api/agent/round-trip-check', SESSION_TOKEN, { root: 'filesystem', path: collisionName });
  ok('project_preview_collision_uses_selected_filesystem_root', filesystemPreview.status === 200 && filesystemPreview.json?.importReport?.folder === filesystemCollision, `folder=${filesystemPreview.json?.importReport?.folder}`);
  const workspacePreview = await req('POST', '/api/agent/round-trip-check', SESSION_TOKEN, { root: 'workspace', path: collisionName });
  ok('project_preview_collision_uses_selected_workspace_root', workspacePreview.status === 200 && workspacePreview.json?.importReport?.folder === workspaceCollision, `folder=${workspacePreview.json?.importReport?.folder}`);
  const workspaceImport = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: collisionName });
  ok('project_import_collision_uses_selected_workspace_root', workspaceImport.status === 200 && workspaceImport.json?.report?.folder === workspaceCollision, `folder=${workspaceImport.json?.report?.folder}`);
  const filesystemImport = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'filesystem', path: collisionName });
  ok('project_import_collision_uses_selected_filesystem_root', filesystemImport.status === 200 && filesystemImport.json?.report?.folder === filesystemCollision, `folder=${filesystemImport.json?.report?.folder}`);
  const arbitraryClassification = filesystemImport.json?.report?.classification?.find(entry => entry.path === 'filesystem.arbitrary');
  const arbitraryPayload = filesystemImport.json?.workspace?.passthroughFiles?.find(entry => entry.path === 'filesystem.arbitrary');
  ok('project_import_preserves_arbitrary_source_file', arbitraryClassification?.class === 'binary' && arbitraryPayload?.reason === 'binary' && Buffer.from(arbitraryPayload.content, 'base64').toString('utf8') === 'filesystem');
  const projectTraversal = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'filesystem', path: '../outside' });
  ok('project_import_selected_root_traversal_rejected', projectTraversal.status === 400, `status=${projectTraversal.status}`);
  const invalidImportRoot = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'elsewhere', path: collisionName });
  ok('project_import_invalid_root_rejected', invalidImportRoot.status === 400, `status=${invalidImportRoot.status}`);

  // --- complete artifact/deploy route: arbitrary >legacy-cap payload + packed game output ---
  const hostileName = 'hostile_artifact_mod';
  const hostileSource = path.join(safeWorkspace, hostileName);
  const hostileWrite = (rel, bytes) => {
    const file = path.join(hostileSource, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  };
  hostileWrite('content.xml', '<?xml version="1.0"?><content id="hostile_artifact_mod" name="Hostile Artifact Mod" version="100"/>');
  hostileWrite('md/source.xml', '<?xml version="1.0"?><mdscript name="HostileArtifact"><cues/></mdscript>');
  hostileWrite('assets/large.weird', Buffer.alloc((7 * 1024 * 1024) + 31, 0x4a));
  hostileWrite('unknown/船/custom.noext', Buffer.from([0x00, 0xff, 0x01, 0x7f]));
  hostileWrite('runtime/state.db', 'source placeholder');
  hostileWrite('.git/config', 'must not deploy');
  hostileWrite('.forgeartifact.json', JSON.stringify({ runtimeOwned: ['runtime/**'] }));
  const sourceSentinels = new Map([
    ['assets/large.weird', crypto.createHash('sha256').update(fs.readFileSync(path.join(hostileSource, 'assets', 'large.weird'))).digest('hex')],
    ['.git/config', crypto.createHash('sha256').update(fs.readFileSync(path.join(hostileSource, '.git', 'config'))).digest('hex')],
    ['.forgeartifact.json', crypto.createHash('sha256').update(fs.readFileSync(path.join(hostileSource, '.forgeartifact.json'))).digest('hex')],
  ]);
  const hostileLive = path.join(liveExtensions, hostileName);
  fs.mkdirSync(path.join(hostileLive, 'runtime'), { recursive: true });
  fs.copyFileSync(path.join(hostileSource, 'content.xml'), path.join(hostileLive, 'content.xml'));
  fs.writeFileSync(path.join(hostileLive, 'runtime', 'state.db'), 'live mutable state');
  fs.writeFileSync(path.join(hostileLive, 'stale-loose.txt'), 'must disappear');
  const hostileImport = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: hostileName });
  ok('hostile_mod_imported_from_workspace', hostileImport.status === 200 && hostileImport.json?.success === true, `status=${hostileImport.status}`);
  const hostileScratchBuild = await req('POST', '/api/agent/artifact/build', SESSION_TOKEN, { workspace: hostileImport.json?.workspace, format: 'catalog' });
  const hostileScratchPath = path.join(safeWorkspace, '.forge-builds', 'catalog', hostileName);
  ok('hostile_scratch_artifact_build_verified', hostileScratchBuild.status === 200 && hostileScratchBuild.json?.success === true && hostileScratchBuild.json?.artifact?.verified === true, `status=${hostileScratchBuild.status}`);
  ok('scratch_artifact_stays_under_workspace', hostileScratchBuild.json?.artifactPath === hostileScratchPath && fs.existsSync(path.join(hostileScratchPath, 'ext_01.cat')) && !fs.existsSync(path.join(liveExtensions, hostileName, 'ext_01.cat')));
  const invalidArtifactFormat = await req('POST', '/api/agent/artifact/build', SESSION_TOKEN, { workspace: hostileImport.json?.workspace, format: 'rar' });
  ok('artifact_build_rejects_unknown_format', invalidArtifactFormat.status === 400);
  const hostileDeployPreview = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, { workspace: hostileImport.json?.workspace, deployFormat: 'catalog', dryRun: true });
  const hostileDeploy = await req('POST', '/api/agent/deploy', SESSION_TOKEN, { workspace: hostileImport.json?.workspace, deployFormat: 'catalog', ...deployIdentity(hostileDeployPreview.json) });
  ok('hostile_mod_deployed_as_verified_catalog_artifact', hostileDeploy.status === 200 && hostileDeploy.json?.success === true && hostileDeploy.json?.artifact?.verified === true && hostileDeploy.json?.artifact?.mode === 'catalog', `status=${hostileDeploy.status} artifact=${JSON.stringify(hostileDeploy.json?.artifact || {})}`);
  ok('catalog_deploy_preserves_validation_source_identity', Array.isArray(hostileDeploy.json?.workspace?.nodes)
    && deployValidationIdentityMatches(hostileDeployPreview.json, hostileDeploy.json));
  const hostileLooseStage = path.join(safeWorkspace, '.forge-builds', 'loose', hostileName);
  ok('deploy_stages_outside_source_checkout', hostileDeploy.json?.lastDeploy?.stagingPath === hostileLooseStage && fs.existsSync(path.join(hostileLooseStage, 'assets', 'large.weird')));
  ok('build_and_deploy_leave_source_checkout_byte_identical', [...sourceSentinels].every(([rel, expected]) => {
    const sourceFile = path.join(hostileSource, ...rel.split('/'));
    return fs.existsSync(sourceFile) && crypto.createHash('sha256').update(fs.readFileSync(sourceFile)).digest('hex') === expected;
  }));
  ok('hostile_deploy_keeps_content_loose_and_packs_payload', fs.existsSync(path.join(hostileLive, 'content.xml')) && fs.existsSync(path.join(hostileLive, 'ext_01.cat')) && fs.existsSync(path.join(hostileLive, 'ext_01.dat')) && !fs.existsSync(path.join(hostileLive, 'assets')));
  ok('hostile_deploy_removes_stale_and_dev_metadata', !fs.existsSync(path.join(hostileLive, 'stale-loose.txt')) && !fs.existsSync(path.join(hostileLive, '.git')));
  ok('hostile_deploy_preserves_declared_runtime_state', fs.readFileSync(path.join(hostileLive, 'runtime', 'state.db'), 'utf8') === 'live mutable state');
  const catLines = fs.readFileSync(path.join(hostileLive, 'ext_01.cat'), 'utf8').trim().split(/\r?\n/);
  let datOffset = 0;
  let largeEntry = null;
  for (const line of catLines) {
    const parts = line.split(' ');
    const size = Number(parts.at(-3));
    const name = parts.slice(0, -3).join(' ');
    if (name === 'assets/large.weird') largeEntry = { offset: datOffset, size };
    datOffset += size;
  }
  let packedLargeHash = '';
  if (largeEntry) {
    const dat = fs.openSync(path.join(hostileLive, 'ext_01.dat'), 'r');
    const packed = Buffer.alloc(largeEntry.size);
    try { fs.readSync(dat, packed, 0, packed.length, largeEntry.offset); } finally { fs.closeSync(dat); }
    packedLargeHash = crypto.createHash('sha256').update(packed).digest('hex');
  }
  const sourceLargeHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(hostileSource, 'assets', 'large.weird'))).digest('hex');
  ok('hostile_large_payload_hash_identical_through_http_deploy', Boolean(largeEntry) && packedLargeHash === sourceLargeHash);
  ok('hostile_unicode_unknown_path_cataloged', catLines.some(line => line.startsWith('unknown/船/custom.noext ')));

  // --- B109: platform release routes -----------------------------------------------------
  // Complete disk-backed input, including a binary that cannot be reconstructed from a
  // text-only browser manifest. Nexus must reopen/extract it; Steam must stage verified
  // catalogs and stop before Egosoft's interactive upload boundary.
  const releaseName = 'platform_release_fixture';
  const releaseSource = path.join(safeWorkspace, releaseName);
  fs.mkdirSync(path.join(releaseSource, 'md'), { recursive: true });
  fs.mkdirSync(path.join(releaseSource, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(releaseSource, 'content.xml'), '<?xml version="1.0"?><content id="platform_release_fixture" name="Platform Release Fixture" version="100" author="Forge Route Test" description="Verified platform packaging fixture"/>');
  fs.writeFileSync(path.join(releaseSource, 'md', 'release.xml'), '<?xml version="1.0"?><mdscript name="PlatformRelease"><cues/></mdscript>');
  const releaseBinary = Buffer.from([0x00, 0xff, 0x01, 0x7f, 0x42]);
  fs.writeFileSync(path.join(releaseSource, 'assets', 'opaque.bin'), releaseBinary);
  const previewBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(path.join(releaseSource, 'preview.png'), previewBytes);
  fs.writeFileSync(path.join(releaseSource, 'preview.jpg'), 'unused alternate preview must not leak into Steam staging');
  let releaseImport = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: releaseName });
  ok('release_fixture_imported_from_disk', releaseImport.status === 200 && !!releaseImport.json?.workspace, `status=${releaseImport.status}`);

  const releaseRoot = path.join(safeWorkspace, '.forge-builds', 'releases');
  const noWorkspaceRelease = await req('POST', '/api/agent/release/nexus/prepare', SESSION_TOKEN, {});
  ok('nexus_release_requires_explicit_workspace',
    isProjectInputRefusal(noWorkspaceRelease)
      && noWorkspaceRelease.json.error === 'Body must include the explicit workspace to package.'
      && Array.isArray(noWorkspaceRelease.json.failedStages) && noWorkspaceRelease.json.failedStages.length === 0,
    JSON.stringify(noWorkspaceRelease.json));
  ok('missing_workspace_release_writes_nothing', !fs.existsSync(releaseRoot));

  fs.writeFileSync(path.join(releaseSource, 'after-import.txt'), 'stale source proof');
  const staleRelease = await req('POST', '/api/agent/release/nexus/prepare', SESSION_TOKEN, { workspace: releaseImport.json.workspace });
  ok('release_refuses_stale_imported_source', staleRelease.status === 409 && staleRelease.json?.code === 'RELEASE_SOURCE_STALE', `status=${staleRelease.status} code=${staleRelease.json?.code}`);
  ok('stale_release_writes_nothing', !fs.existsSync(releaseRoot));
  releaseImport = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: releaseName });
  ok('release_fixture_reimport_refreshes_source_stamp', releaseImport.status === 200 && !!releaseImport.json?.workspace, `status=${releaseImport.status}`);

  const escapedReleaseRoot = path.join(tmp, 'escaped-release-root');
  fs.mkdirSync(escapedReleaseRoot);
  fs.mkdirSync(path.dirname(releaseRoot), { recursive: true });
  fs.symlinkSync(escapedReleaseRoot, releaseRoot, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedReleaseOutput = await req('POST', '/api/agent/release/nexus/prepare', SESSION_TOKEN, { workspace: releaseImport.json.workspace });
  ok('release_refuses_junction_output_root', linkedReleaseOutput.status === 409 && linkedReleaseOutput.json?.code === 'RELEASE_OUTPUT_ROOT_UNSAFE' && linkedReleaseOutput.json?.failedStages?.includes('output'), `status=${linkedReleaseOutput.status} code=${linkedReleaseOutput.json?.code}`);
  ok('release_junction_writes_nothing_outside_workspace', fs.readdirSync(escapedReleaseRoot).length === 0);
  fs.unlinkSync(releaseRoot);

  const invalidReleaseWorkspace = { ...releaseImport.json.workspace, author: '   ', description: '   ' };
  const invalidRelease = await req('POST', '/api/agent/release/nexus/prepare', SESSION_TOKEN, { workspace: invalidReleaseWorkspace });
  ok('nexus_release_rejects_missing_manifest_metadata', invalidRelease.status === 422 && invalidRelease.json?.code === 'RELEASE_MANIFEST_INVALID', `status=${invalidRelease.status} code=${invalidRelease.json?.code}`);
  ok('invalid_manifest_release_writes_no_zip', !fs.existsSync(path.join(releaseRoot, 'nexus')));

  const nexusRelease = await req('POST', '/api/agent/release/nexus/prepare', SESSION_TOKEN, { workspace: releaseImport.json.workspace, bump: 'patch' });
  ok('nexus_release_is_reopen_verified', nexusRelease.status === 200 && nexusRelease.json?.status === 'VERIFIED' && /^[a-f0-9]{64}$/.test(String(nexusRelease.json?.sha256 || '')), `status=${nexusRelease.status} state=${nexusRelease.json?.status}`);
  ok('nexus_release_report_persisted', fs.existsSync(nexusRelease.json?.zipPath || '') && fs.existsSync(nexusRelease.json?.reportPath || ''));
  const nexusExtract = path.join(tmp, 'nexus-extracted');
  fs.mkdirSync(nexusExtract, { recursive: true });
  const extract = process.platform === 'win32'
    ? spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', nexusRelease.json?.zipPath || '', '-C', nexusExtract], { encoding: 'utf8', shell: false, windowsHide: true })
    : spawnSync('unzip', ['-q', nexusRelease.json?.zipPath || '', '-d', nexusExtract], { encoding: 'utf8' });
  ok('nexus_zip_extracts_with_independent_system_tool', extract.status === 0, String(extract.stderr || '').slice(-200));
  const extractedBinary = path.join(nexusExtract, releaseName, 'assets', 'opaque.bin');
  ok('nexus_extracted_binary_is_byte_identical', fs.existsSync(extractedBinary) && crypto.createHash('sha256').update(fs.readFileSync(extractedBinary)).digest('hex') === crypto.createHash('sha256').update(releaseBinary).digest('hex'));
  ok('nexus_archive_has_single_mod_root', fs.readdirSync(nexusExtract).join(',') === releaseName, fs.readdirSync(nexusExtract).join(','));
  const nexusExportResponse = await fetch(`${BASE}/api/agent/release/artifact/download`, {
    method: 'POST', headers: { Authorization: `Bearer ${SESSION_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'nexus', modId: releaseName, artifactPath: nexusRelease.json?.zipPath }),
  });
  const nexusExportBytes = Buffer.from(await nexusExportResponse.arrayBuffer());
  ok('nexus_export_reopens_report_backed_artifact', nexusExportResponse.status === 200 && nexusExportBytes.equals(fs.readFileSync(nexusRelease.json.zipPath)) && nexusExportResponse.headers.get('x-x4-forge-sha256') === nexusRelease.json.sha256, `status=${nexusExportResponse.status}`);
  const exportReceipt = await req('POST', '/api/agent/release/export/receipt', SESSION_TOKEN, { platform: 'nexus', modId: releaseName, method: 'browser-save', destination: 'platform_release_fixture_v101.zip', artifactPath: nexusRelease.json.zipPath, sha256: nexusRelease.json.sha256, sizeBytes: nexusRelease.json.sizeBytes });
  ok('verified_export_receipt_is_recorded', exportReceipt.status === 200 && exportReceipt.json?.status === 'RECORDED' && exportReceipt.json?.sha256 === nexusRelease.json.sha256, `status=${exportReceipt.status}`);
  const forgedExportReceipt = await req('POST', '/api/agent/release/export/receipt', SESSION_TOKEN, { platform: 'nexus', modId: releaseName, method: 'browser-save', destination: 'forged.zip', artifactPath: nexusRelease.json.zipPath, sha256: '0'.repeat(64), sizeBytes: nexusRelease.json.sizeBytes });
  ok('forged_export_receipt_is_refused', forgedExportReceipt.status === 409 && forgedExportReceipt.json?.code === 'RELEASE_EXPORT_RECEIPT_MISMATCH', `status=${forgedExportReceipt.status} code=${forgedExportReceipt.json?.code}`);
  const agentExportReceipt = await req('POST', '/api/agent/release/export/receipt', deployKey, { platform: 'nexus', modId: releaseName, method: 'browser-save', destination: 'agent-claimed.zip', artifactPath: nexusRelease.json.zipPath, sha256: nexusRelease.json.sha256, sizeBytes: nexusRelease.json.sizeBytes });
  ok('agent_key_cannot_claim_user_export_receipt', agentExportReceipt.status === 403, `status=${agentExportReceipt.status}`);
  const invalidExportReceipt = await req('POST', '/api/agent/release/export/receipt', SESSION_TOKEN, { platform: 'nexus', modId: releaseName, method: 'browser-save', destination: 'fixture.zip', sha256: 'not-a-hash', sizeBytes: 1 });
  ok('invalid_export_receipt_is_refused',
    isProjectInputRefusal(invalidExportReceipt)
      && invalidExportReceipt.json.error === 'artifactPath must be a valid bounded string.',
    JSON.stringify(invalidExportReceipt.json));
  const pristineNexusZip = fs.readFileSync(nexusRelease.json.zipPath);
  fs.appendFileSync(nexusRelease.json.zipPath, Buffer.from('substitution'));
  const substitutedNexusExport = await req('POST', '/api/agent/release/artifact/download', SESSION_TOKEN, { platform: 'nexus', modId: releaseName, artifactPath: nexusRelease.json.zipPath });
  ok('nexus_export_refuses_substituted_artifact', substitutedNexusExport.status === 409 && substitutedNexusExport.json?.code === 'RELEASE_ARTIFACT_VERIFICATION_FAILED', `status=${substitutedNexusExport.status}`);
  fs.writeFileSync(nexusRelease.json.zipPath, pristineNexusZip);

  ok('agent_key_cannot_select_or_probe_steam_tool', (await req('POST', '/api/agent/release/steam/prepare', deployKey, { workspace: releaseImport.json.workspace })).status === 403);
  const overlongSteamName = 'a'.repeat(33);
  const overlongSteamSource = path.join(safeWorkspace, overlongSteamName);
  fs.mkdirSync(path.join(overlongSteamSource, 'md'), { recursive: true });
  fs.mkdirSync(path.join(overlongSteamSource, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(overlongSteamSource, 'content.xml'), `<?xml version="1.0"?><content id="overlong_steam_fixture" name="Overlong Steam Fixture" version="100" author="Forge Route Test" description="Folder bound negative"/>`);
  fs.writeFileSync(path.join(overlongSteamSource, 'md', 'main.xml'), '<?xml version="1.0"?><mdscript name="OverlongSteamFixture"><cues/></mdscript>');
  fs.writeFileSync(path.join(overlongSteamSource, 'assets', 'payload.txt'), 'real payload keeps the platform negative past empty-extension validation');
  const overlongSteamImport = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: overlongSteamName });
  const invalidSteamFolder = await req('POST', '/api/agent/release/steam/prepare', SESSION_TOKEN, { workspace: overlongSteamImport.json?.workspace });
  ok('steam_release_rejects_overlong_workshop_folder', invalidSteamFolder.status === 422 && invalidSteamFolder.json?.code === 'STEAM_FOLDER_NAME_INVALID' && invalidSteamFolder.json?.failedStages?.includes('folder'), `status=${invalidSteamFolder.status} code=${invalidSteamFolder.json?.code}`);
  ok('invalid_steam_folder_writes_no_staging', !fs.existsSync(path.join(releaseRoot, 'steam', 'a'.repeat(33))));
  const noPreviewName = 'platform_release_no_preview';
  const noPreviewSource = path.join(safeWorkspace, noPreviewName);
  fs.mkdirSync(path.join(noPreviewSource, 'md'), { recursive: true });
  fs.mkdirSync(path.join(noPreviewSource, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(noPreviewSource, 'content.xml'), '<?xml version="1.0"?><content id="platform_release_no_preview" name="No Preview Fixture" version="100" author="Forge Route Test" description="Missing preview negative"/>');
  fs.writeFileSync(path.join(noPreviewSource, 'md', 'main.xml'), '<?xml version="1.0"?><mdscript name="NoPreviewFixture"><cues/></mdscript>');
  fs.writeFileSync(path.join(noPreviewSource, 'assets', 'payload.txt'), 'real payload keeps the platform negative past empty-extension validation');
  const noPreviewImport = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: noPreviewName });
  const steamMissingPreview = await req('POST', '/api/agent/release/steam/prepare', SESSION_TOKEN, { workspace: noPreviewImport.json?.workspace });
  ok('steam_release_reports_missing_preview_stage', steamMissingPreview.status === 422 && steamMissingPreview.json?.code === 'STEAM_PREVIEW_REQUIRED', `status=${steamMissingPreview.status} code=${steamMissingPreview.json?.code}`);
  const firstPublishMinor = await req('POST', '/api/agent/release/steam/prepare', SESSION_TOKEN, { workspace: releaseImport.json.workspace, minorUpdate: true });
  ok('steam_first_publish_rejects_minor_before_staging', firstPublishMinor.status === 422 && firstPublishMinor.json?.code === 'STEAM_MINOR_UPDATE_NOT_APPLICABLE' && firstPublishMinor.json?.failedStages?.includes('version-mode'), `status=${firstPublishMinor.status} code=${firstPublishMinor.json?.code}`);

  const steamWithoutTool = await req('POST', '/api/agent/release/steam/prepare', SESSION_TOKEN, { workspace: releaseImport.json.workspace });
  ok('steam_local_artifacts_survive_missing_tool', steamWithoutTool.status === 200 && steamWithoutTool.json?.status === 'PARTIAL' && steamWithoutTool.json?.readyForUpload === false && steamWithoutTool.json?.failedStages?.includes('tool'), `status=${steamWithoutTool.status} state=${steamWithoutTool.json?.status}`);
  const stagedPreviews = fs.readdirSync(steamWithoutTool.json?.targetPath || '').filter(name => /^preview\.(?:png|jpe?g)$/i.test(name));
  ok('steam_stages_exactly_one_selected_preview', stagedPreviews.length === 1 && stagedPreviews[0] === 'preview.png', stagedPreviews.join(','));
  ok('steam_backup_has_export_receipt', Number(steamWithoutTool.json?.backupSizeBytes) > 0 && /^[a-f0-9]{64}$/.test(String(steamWithoutTool.json?.backupHash || '')));
  const steamExportResponse = await fetch(`${BASE}/api/agent/release/artifact/download`, {
    method: 'POST', headers: { Authorization: `Bearer ${SESSION_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'steam', modId: releaseName, artifactPath: steamWithoutTool.json?.backupPath }),
  });
  const steamExportBytes = Buffer.from(await steamExportResponse.arrayBuffer());
  ok('steam_rollback_export_reopens_report_backed_artifact', steamExportResponse.status === 200 && steamExportBytes.equals(fs.readFileSync(steamWithoutTool.json.backupPath)), `status=${steamExportResponse.status}`);
  ok('steam_missing_tool_still_builds_stage_and_backup', fs.existsSync(steamWithoutTool.json?.targetPath || '') && fs.existsSync(steamWithoutTool.json?.backupPath || ''));

  const fixtureTool = path.join(safeWorkspace, 'tools', 'WorkshopTool.exe');
  fs.mkdirSync(path.dirname(fixtureTool), { recursive: true });
  const fixturePe = Buffer.alloc(132);
  Buffer.from('MZ').copy(fixturePe, 0);
  fixturePe.writeUInt32LE(128, 0x3c);
  Buffer.from('PE\0\0', 'binary').copy(fixturePe, 128);
  fs.writeFileSync(fixtureTool, fixturePe);
  const steamReady = await req('POST', '/api/agent/release/steam/prepare', SESSION_TOKEN, { workspace: releaseImport.json.workspace, toolPath: fixtureTool });
  ok('steam_release_ready_for_interactive_tool', steamReady.status === 200 && steamReady.json?.status === 'READY_FOR_INTERACTIVE_UPLOAD' && steamReady.json?.readyForUpload === true, `status=${steamReady.status} state=${steamReady.json?.status}`);
  ok('steam_first_publish_command_uses_official_shape_without_repacking', steamReady.json?.command?.mode === 'publishx4' && steamReady.json?.command?.args?.[0] === 'publishx4' && !steamReady.json?.command?.args?.includes('-buildcat'), JSON.stringify(steamReady.json?.command || {}));
  ok('steam_stage_contains_verified_catalogs_and_preview', fs.existsSync(path.join(steamReady.json?.targetPath || '', 'ext_01.cat')) && fs.existsSync(path.join(steamReady.json?.targetPath || '', 'ext_01.dat')) && fs.existsSync(path.join(steamReady.json?.targetPath || '', 'preview.png')));
  const beforeWorkshop = await req('POST', '/api/agent/release/steam/verify', SESSION_TOKEN, { modId: releaseName });
  ok('steam_post_tool_verify_rejects_missing_workshop_id', beforeWorkshop.status === 409 && beforeWorkshop.json?.code === 'STEAM_WORKSHOP_ID_MISSING', `status=${beforeWorkshop.status}`);

  const steamContentPath = path.join(steamReady.json.targetPath, 'content.xml');
  const originalSteamContent = fs.readFileSync(steamContentPath);
  fs.rmSync(steamContentPath, { force: true });
  const missingSteamContent = await req('POST', '/api/agent/release/steam/verify', SESSION_TOKEN, { modId: releaseName });
  ok('steam_post_tool_verify_names_missing_manifest', missingSteamContent.status === 409 && missingSteamContent.json?.code === 'STEAM_CONTENT_MANIFEST_MISSING' && missingSteamContent.json?.failedStages?.includes('post-tool'), `status=${missingSteamContent.status} code=${missingSteamContent.json?.code}`);
  fs.writeFileSync(steamContentPath, originalSteamContent);
  fs.writeFileSync(steamContentPath, fs.readFileSync(steamContentPath, 'utf8').replace(/\bid="[^"]*"/, 'id="ws_123456789"'));
  const workshopIdOnlyContent = fs.readFileSync(steamContentPath, 'utf8');
  fs.writeFileSync(steamContentPath, workshopIdOnlyContent.replace('author="Forge Route Test"', 'author="Tampered Author"'));
  const manifestDriftResult = await req('POST', '/api/agent/release/steam/verify', SESSION_TOKEN, { modId: releaseName });
  ok('steam_post_tool_verify_rejects_non_workshop_manifest_drift', manifestDriftResult.status === 409 && manifestDriftResult.json?.code === 'STEAM_POST_TOOL_MANIFEST_DRIFT' && manifestDriftResult.json?.failedStages?.includes('post-tool'), `status=${manifestDriftResult.status} code=${manifestDriftResult.json?.code}`);
  fs.writeFileSync(steamContentPath, workshopIdOnlyContent);
  const unexpectedSteamPayload = path.join(steamReady.json.targetPath, 'unexpected-payload.txt');
  fs.writeFileSync(unexpectedSteamPayload, 'must be rejected');
  const addedWorkshopResult = await req('POST', '/api/agent/release/steam/verify', SESSION_TOKEN, { modId: releaseName });
  ok('steam_post_tool_verify_rejects_added_payload', addedWorkshopResult.status === 409 && addedWorkshopResult.json?.code === 'STEAM_POST_TOOL_INTEGRITY_FAILED' && String(addedWorkshopResult.json?.error || '').includes('Unexpected staged payload'), `status=${addedWorkshopResult.status} code=${addedWorkshopResult.json?.code}`);
  fs.rmSync(unexpectedSteamPayload, { force: true });
  const steamDatPath = path.join(steamReady.json.targetPath, 'ext_01.dat');
  const originalSteamDat = fs.readFileSync(steamDatPath);
  const corruptSteamDat = Buffer.from(originalSteamDat);
  corruptSteamDat[0] ^= 0xff;
  fs.writeFileSync(steamDatPath, corruptSteamDat);
  const corruptWorkshopResult = await req('POST', '/api/agent/release/steam/verify', SESSION_TOKEN, { modId: releaseName });
  ok('steam_post_tool_verify_rejects_changed_payload', corruptWorkshopResult.status === 409 && corruptWorkshopResult.json?.code === 'STEAM_POST_TOOL_INTEGRITY_FAILED' && corruptWorkshopResult.json?.failedStages?.includes('post-tool'), `status=${corruptWorkshopResult.status}`);
  fs.writeFileSync(steamDatPath, originalSteamDat);
  const verifiedWorkshopResult = await req('POST', '/api/agent/release/steam/verify', SESSION_TOKEN, { modId: releaseName });
  ok('steam_post_tool_verify_accepts_id_only_manifest_change', verifiedWorkshopResult.status === 200 && verifiedWorkshopResult.json?.status === 'VERIFIED_AFTER_WORKSHOP_TOOL' && verifiedWorkshopResult.json?.workshopId === 'ws_123456789', `status=${verifiedWorkshopResult.status}`);
  ok('steam_source_manifest_adoption_remains_explicit', verifiedWorkshopResult.json?.sourceManifestAdoptionRequired === true);
  const sourceManifestPath = path.join(releaseSource, 'content.xml');
  const sourceBeforeAdoption = fs.readFileSync(sourceManifestPath);
  const reportBeforeAdoption = fs.readFileSync(steamReady.json.reportPath);
  const adoptionPreview = await req('POST', '/api/agent/release/steam/adopt', SESSION_TOKEN, { modId: releaseName, apply: false });
  ok('steam_adoption_preview_is_non_mutating', adoptionPreview.status === 200 && adoptionPreview.json?.status === 'READY_TO_ADOPT' && adoptionPreview.json?.workshopId === 'ws_123456789' && /^[a-f0-9]{64}$/.test(adoptionPreview.json?.bindingHash) && fs.readFileSync(sourceManifestPath).equals(sourceBeforeAdoption), `status=${adoptionPreview.status} state=${adoptionPreview.json?.status}`);
  const adoptionConfirmation = { modId: releaseName, apply: true, expectedSourceSha256: adoptionPreview.json?.beforeSha256, expectedWorkshopId: adoptionPreview.json?.workshopId };
  const unboundAdoption = await req('POST', '/api/agent/release/steam/adopt', SESSION_TOKEN, adoptionConfirmation);
  ok('steam_adoption_refuses_missing_preview_binding', unboundAdoption.status === 409 && unboundAdoption.json?.code === 'STEAM_ADOPTION_PREVIEW_CHANGED'
    && fs.readFileSync(sourceManifestPath).equals(sourceBeforeAdoption) && fs.readFileSync(steamReady.json.reportPath).equals(reportBeforeAdoption),
  `status=${unboundAdoption.status} code=${unboundAdoption.json?.code}`);
  const boundAdoption = { ...adoptionConfirmation, expectedBindingHash: adoptionPreview.json?.bindingHash };
  fs.appendFileSync(sourceManifestPath, '\n<!-- concurrent source change -->');
  const staleAdoption = await req('POST', '/api/agent/release/steam/adopt', SESSION_TOKEN, boundAdoption);
  ok('steam_adoption_refuses_source_changed_after_preview', staleAdoption.status === 409 && staleAdoption.json?.code === 'STEAM_ADOPTION_SOURCE_CHANGED' && staleAdoption.json?.failedStages?.includes('adoption'), `status=${staleAdoption.status} code=${staleAdoption.json?.code}`);
  fs.writeFileSync(sourceManifestPath, sourceBeforeAdoption);
  const staleBinding = await req('POST', '/api/agent/release/steam/adopt', SESSION_TOKEN, boundAdoption);
  ok('steam_adoption_refuses_old_binding_after_source_bytes_restored', staleBinding.status === 409 && staleBinding.json?.code === 'STEAM_ADOPTION_PREVIEW_CHANGED'
    && fs.readFileSync(sourceManifestPath).equals(sourceBeforeAdoption) && fs.readFileSync(steamReady.json.reportPath).equals(reportBeforeAdoption),
  `status=${staleBinding.status} code=${staleBinding.json?.code}`);
  const renewedAdoption = await req('POST', '/api/agent/release/steam/adopt', SESSION_TOKEN, { modId: releaseName, apply: false });
  ok('steam_adoption_renewed_preview_binds_restored_source', renewedAdoption.status === 200 && /^[a-f0-9]{64}$/.test(renewedAdoption.json?.bindingHash)
    && renewedAdoption.json?.bindingHash !== adoptionPreview.json?.bindingHash, `status=${renewedAdoption.status}`);
  const reverifiedWorkshopResult = await req('POST', '/api/agent/release/steam/verify', SESSION_TOKEN, { modId: releaseName });
  const reverifiedReport = fs.readFileSync(steamReady.json.reportPath);
  const staleReport = await req('POST', '/api/agent/release/steam/adopt', SESSION_TOKEN, { ...adoptionConfirmation, expectedBindingHash: renewedAdoption.json?.bindingHash });
  ok('steam_adoption_refuses_old_binding_after_same_bytes_reverification', reverifiedWorkshopResult.status === 200
    && staleReport.status === 409 && staleReport.json?.code === 'STEAM_ADOPTION_PREVIEW_CHANGED'
    && fs.readFileSync(sourceManifestPath).equals(sourceBeforeAdoption) && fs.readFileSync(steamReady.json.reportPath).equals(reverifiedReport),
  `verify=${reverifiedWorkshopResult.status} apply=${staleReport.status} code=${staleReport.json?.code}`);
  const currentAdoption = await req('POST', '/api/agent/release/steam/adopt', SESSION_TOKEN, { modId: releaseName, apply: false });
  const adoptedWorkshop = await req('POST', '/api/agent/release/steam/adopt', SESSION_TOKEN, {
    ...adoptionConfirmation, expectedBindingHash: currentAdoption.json?.bindingHash,
  });
  ok('steam_adoption_writes_only_after_guarded_confirmation', adoptedWorkshop.status === 200 && adoptedWorkshop.json?.status === 'VERIFIED_AND_ADOPTED' && adoptedWorkshop.json?.sourceReimportRequired === true && /id="ws_123456789"/.test(fs.readFileSync(sourceManifestPath, 'utf8')), `status=${adoptedWorkshop.status} state=${adoptedWorkshop.json?.status}`);

  const updateName = 'platform_release_update';
  const updateSource = path.join(safeWorkspace, updateName);
  fs.mkdirSync(path.join(updateSource, 'md'), { recursive: true });
  fs.mkdirSync(path.join(updateSource, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(updateSource, 'content.xml'), '<?xml version="1.0"?><content id="ws_987654321" name="Platform Release Update" version="200" author="Forge Route Test" description="Existing Workshop update fixture"/>');
  fs.writeFileSync(path.join(updateSource, 'md', 'update.xml'), '<?xml version="1.0"?><mdscript name="PlatformReleaseUpdate"><cues/></mdscript>');
  fs.writeFileSync(path.join(updateSource, 'assets', 'payload.txt'), 'existing Workshop update payload');
  const updateImport = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: updateName });
  ok('steam_update_fixture_imported_from_disk', updateImport.status === 200 && updateImport.json?.workspace?.contentId === 'ws_987654321', `status=${updateImport.status} contentId=${updateImport.json?.workspace?.contentId}`);
  const nexusWorkshopIdentity = await req('POST', '/api/agent/release/nexus/prepare', SESSION_TOKEN, { workspace: updateImport.json.workspace });
  const nexusWorkshopReport = nexusWorkshopIdentity.status === 200 ? JSON.parse(fs.readFileSync(nexusWorkshopIdentity.json.reportPath, 'utf8')) : null;
  ok('nexus_uses_imported_folder_not_workshop_content_id', nexusWorkshopIdentity.status === 200 && nexusWorkshopIdentity.json?.folderName === updateName && nexusWorkshopReport?.entries?.every(entry => entry.path.startsWith(`${updateName}/`)), `status=${nexusWorkshopIdentity.status} body=${JSON.stringify(nexusWorkshopIdentity.json || {})}`);
  const steamMinorUpdate = await req('POST', '/api/agent/release/steam/prepare', SESSION_TOKEN, { workspace: updateImport.json.workspace, toolPath: fixtureTool, changeNote: 'Deliberately unchanged version', minorUpdate: true });
  ok('steam_existing_update_allows_omitted_preview', steamMinorUpdate.status === 200 && steamMinorUpdate.json?.status === 'READY_FOR_INTERACTIVE_UPLOAD' && steamMinorUpdate.json?.preview === null && steamMinorUpdate.json?.stages?.some(stage => stage.id === 'preview' && stage.status === 'skipped'), `status=${steamMinorUpdate.status} body=${JSON.stringify(steamMinorUpdate.json || {})}`);
  ok('steam_deliberately_unchanged_update_uses_minor', steamMinorUpdate.json?.command?.mode === 'update' && steamMinorUpdate.json?.command?.args?.includes('-minor') && !steamMinorUpdate.json?.command?.args?.includes('-preview'), JSON.stringify(steamMinorUpdate.json?.command || {}));
  ok('steam_update_preserves_folder_identity_separate_from_workshop_id', steamMinorUpdate.json?.folderName === updateName && path.basename(steamMinorUpdate.json?.targetPath || '') === updateName && steamMinorUpdate.json?.workshopId === 'ws_987654321', `folder=${steamMinorUpdate.json?.folderName} target=${steamMinorUpdate.json?.targetPath}`);
  ok('steam_update_without_preview_stages_no_preview_file', typeof steamMinorUpdate.json?.targetPath === 'string' && fs.existsSync(steamMinorUpdate.json.targetPath) && !fs.readdirSync(steamMinorUpdate.json.targetPath).some(name => /^preview\.(?:png|jpe?g)$/i.test(name)));
  const steamVersionedUpdate = await req('POST', '/api/agent/release/steam/prepare', SESSION_TOKEN, { workspace: updateImport.json.workspace, toolPath: fixtureTool, changeNote: 'Version already increased' });
  ok('steam_normal_update_omits_minor', steamVersionedUpdate.status === 200 && steamVersionedUpdate.json?.command?.mode === 'update' && !steamVersionedUpdate.json?.command?.args?.includes('-minor'), JSON.stringify(steamVersionedUpdate.json?.command || {}));
  const releaseHistory = await req('GET', '/api/agent/history?kind=package', SESSION_TOKEN);
  const releaseHistoryRows = releaseHistory.json?.rows || [];
  ok('platform_release_actions_are_in_agent_history', releaseHistory.status === 200
    && releaseHistoryRows.length >= 12
    && releaseHistoryRows.every(row => row.kind === 'package')
    && releaseHistoryRows.some(row => row.outcome?.status === 'ok')
    && releaseHistoryRows.some(row => row.outcome?.code === 'RELEASE_EXPORT_RECEIPT_MISMATCH')
    && releaseHistoryRows.some(row => row.outcome?.code === 'STEAM_ADOPTION_SOURCE_CHANGED'),
  JSON.stringify(releaseHistoryRows.map(row => ({ kind: row.kind, status: row.outcome?.status, code: row.outcome?.code }))));

  // --- #118: Steam release preparation on valid long Windows workspace paths (>260 char scratch prefix) ---
  let longSteamWorkspace = path.join(tmp, 'long-steam-root');
  while (path.join(longSteamWorkspace, '.forge-builds', 'releases', 'steam').length < 228) {
    longSteamWorkspace = path.join(longSteamWorkspace, 'seg_1234567890_abcdefghij');
  }
  const longSteamName = 'long_path_steam_fixture';
  const longSteamSource = path.join(longSteamWorkspace, longSteamName);
  const longSteamRoot = path.join(longSteamWorkspace, '.forge-builds', 'releases', 'steam');
  const longScratchPrefix = path.join(longSteamRoot, `.${longSteamName}.x4forge-steam-next-`);
  fs.mkdirSync(path.join(longSteamSource, 'md'), { recursive: true });
  fs.mkdirSync(path.join(longSteamSource, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(longSteamSource, 'content.xml'), '<?xml version="1.0"?><content id="long_path_steam_fixture" name="Long Path Steam Fixture" version="100" author="Forge Route Test" description="Long Windows path Steam release fixture"/>');
  fs.writeFileSync(path.join(longSteamSource, 'md', 'main.xml'), '<?xml version="1.0"?><mdscript name="LongPathSteamFixture"><cues/></mdscript>');
  fs.writeFileSync(path.join(longSteamSource, 'assets', 'payload.bin'), releaseBinary);
  fs.writeFileSync(path.join(longSteamSource, 'preview.png'), previewBytes);
  try {
    const longConfig = await req('POST', '/api/schema/config', SESSION_TOKEN, { ...deployedRolesConfig, modWorkspacePath: longSteamWorkspace, filesystemPath: safeWorkspace });
    ok('steam_long_path_workspace_configured', longConfig.status === 200 && longScratchPrefix.length >= 273, `status=${longConfig.status} prefixLen=${longScratchPrefix.length}`);
    const longImport = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: longSteamName });
    ok('steam_long_path_fixture_imported', longImport.status === 200 && !!longImport.json?.workspace, `status=${longImport.status}`);

    const longPreparePartial = await req('POST', '/api/agent/release/steam/prepare', SESSION_TOKEN, { workspace: longImport.json?.workspace });
    ok('steam_long_path_prepare_allocates_and_stages_cleanly',
      longPreparePartial.status === 200
      && longPreparePartial.json?.status === 'PARTIAL'
      && typeof longPreparePartial.json?.targetPath === 'string'
      && !longPreparePartial.json.targetPath.startsWith('\\\\?\\')
      && typeof longPreparePartial.json?.backupPath === 'string'
      && !longPreparePartial.json.backupPath.startsWith('\\\\?\\')
      && typeof longPreparePartial.json?.reportPath === 'string'
      && !longPreparePartial.json.reportPath.startsWith('\\\\?\\')
      && fs.existsSync(path.join(longPreparePartial.json.targetPath, 'ext_01.cat'))
      && fs.existsSync(path.join(longPreparePartial.json.targetPath, 'ext_01.dat'))
      && fs.existsSync(path.join(longPreparePartial.json.targetPath, 'preview.png')),
      `status=${longPreparePartial.status} code=${longPreparePartial.json?.code} error=${longPreparePartial.json?.error || ''}`);

    const longPrepareReady = await req('POST', '/api/agent/release/steam/prepare', SESSION_TOKEN, { workspace: longImport.json?.workspace, toolPath: fixtureTool });
    const longSteamEntries = fs.existsSync(longSteamRoot) ? fs.readdirSync(longSteamRoot) : [];
    ok('steam_long_path_repeat_prepare_replaces_target_and_cleans_scratch',
      longPrepareReady.status === 200
      && longPrepareReady.json?.status === 'READY_FOR_INTERACTIVE_UPLOAD'
      && typeof longPrepareReady.json?.command?.display === 'string'
      && !longPrepareReady.json.command.display.includes('\\\\?\\')
      && !longSteamEntries.some(name => name.includes('.x4forge-steam-next-') || name.includes('.x4forge-release-backup-')),
      `status=${longPrepareReady.status} entries=${longSteamEntries.join(',')}`);

    const longBackupDownload = await fetch(`${BASE}/api/agent/release/artifact/download`, {
      method: 'POST', headers: { Authorization: `Bearer ${SESSION_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'steam', modId: longSteamName, artifactPath: longPrepareReady.json?.backupPath }),
    });
    const longBackupBytes = Buffer.from(await longBackupDownload.arrayBuffer());
    ok('steam_long_path_backup_download_matches_hash',
      longBackupDownload.status === 200
      && crypto.createHash('sha256').update(longBackupBytes).digest('hex') === longPrepareReady.json?.backupHash,
      `status=${longBackupDownload.status}`);

    const longVerifyMissing = await req('POST', '/api/agent/release/steam/verify', SESSION_TOKEN, { modId: longSteamName });
    ok('steam_long_path_verify_refuses_missing_id', longVerifyMissing.status === 409 && longVerifyMissing.json?.code === 'STEAM_WORKSHOP_ID_MISSING', `status=${longVerifyMissing.status} code=${longVerifyMissing.json?.code}`);

    const longStagedContent = path.join(longPrepareReady.json.targetPath, 'content.xml');
    fs.writeFileSync(longStagedContent, fs.readFileSync(longStagedContent, 'utf8').replace(/\bid="[^"]*"/, 'id="ws_444555666"'));
    const longVerifyOk = await req('POST', '/api/agent/release/steam/verify', SESSION_TOKEN, { modId: longSteamName });
    ok('steam_long_path_verify_accepts_workshop_id', longVerifyOk.status === 200 && longVerifyOk.json?.status === 'VERIFIED_AFTER_WORKSHOP_TOOL' && longVerifyOk.json?.workshopId === 'ws_444555666', `status=${longVerifyOk.status}`);

    const longAdoptPreview = await req('POST', '/api/agent/release/steam/adopt', SESSION_TOKEN, { modId: longSteamName, apply: false });
    const longAdoptUnbound = await req('POST', '/api/agent/release/steam/adopt', SESSION_TOKEN, {
      modId: longSteamName, apply: true, expectedSourceSha256: longAdoptPreview.json?.beforeSha256, expectedWorkshopId: 'ws_444555666',
    });
    const longAdoptApply = await req('POST', '/api/agent/release/steam/adopt', SESSION_TOKEN, {
      modId: longSteamName, apply: true, expectedSourceSha256: longAdoptPreview.json?.beforeSha256, expectedWorkshopId: 'ws_444555666', expectedBindingHash: longAdoptPreview.json?.bindingHash,
    });
    const longSourceManifest = path.join(longSteamSource, 'content.xml');
    ok('steam_long_path_adoption_preserves_guards_and_writes_source',
      longAdoptPreview.status === 200
      && longAdoptUnbound.status === 409 && longAdoptUnbound.json?.code === 'STEAM_ADOPTION_PREVIEW_CHANGED'
      && longAdoptApply.status === 200 && longAdoptApply.json?.status === 'VERIFIED_AND_ADOPTED'
      && /id="ws_444555666"/.test(fs.readFileSync(longSourceManifest, 'utf8')),
      `preview=${longAdoptPreview.status} unbound=${longAdoptUnbound.status} apply=${longAdoptApply.status}`);

    // Stale source refusal after adoption mutates source content.xml
    const longStalePrepare = await req('POST', '/api/agent/release/steam/prepare', SESSION_TOKEN, { workspace: longImport.json?.workspace });
    ok('steam_long_path_refuses_stale_source', longStalePrepare.status === 409 && longStalePrepare.json?.code === 'RELEASE_SOURCE_STALE', `status=${longStalePrepare.status} code=${longStalePrepare.json?.code}`);

    // Unsafe symlink release root refusal on long path
    const longReimport = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: longSteamName });
    fs.rmSync(longSteamRoot, { recursive: true, force: true });
    const longEscapedTarget = path.join(tmp, 'long-steam-escaped');
    fs.mkdirSync(longEscapedTarget, { recursive: true });
    fs.symlinkSync(longEscapedTarget, longSteamRoot, process.platform === 'win32' ? 'junction' : 'dir');
    const longUnsafeRoot = await req('POST', '/api/agent/release/steam/prepare', SESSION_TOKEN, { workspace: longReimport.json?.workspace });
    ok('steam_long_path_refuses_symlink_release_root',
      longUnsafeRoot.status === 409 && longUnsafeRoot.json?.code === 'RELEASE_OUTPUT_ROOT_UNSAFE' && fs.readdirSync(longEscapedTarget).length === 0,
      `status=${longUnsafeRoot.status} code=${longUnsafeRoot.json?.code}`);
    fs.unlinkSync(longSteamRoot);
  } finally {
    await req('POST', '/api/schema/config', SESSION_TOKEN, deployedRolesConfig);
  }

  // --- #138: Canonical validation surface authority, hash-bound validationReceipt, and GET /api/agent/validation/last ---
  {
    const valFixId = 'val_receipt_fixture';
    const valFixDir = path.join(safeWorkspace, valFixId);
    fs.mkdirSync(path.join(valFixDir, 'md'), { recursive: true });
    fs.writeFileSync(path.join(valFixDir, 'content.xml'), `<?xml version="1.0"?><content id="${valFixId}" name="Validation Receipt Fixture" version="100" author="Forge QA"/>`);
    fs.writeFileSync(path.join(valFixDir, 'md', 'main.xml'),
      '<?xml version="1.0"?><mdscript name="ValReceiptMain"><cues><cue name="Probe" instantiate="true"><conditions><event_game_started/></conditions><actions><set_value name="$s" exact="if @$cship.pilot.seed? then 1 else 0"/></actions></cue></cues></mdscript>');
    await req('POST', '/api/schema/config', SESSION_TOKEN, { ...deployedRolesConfig, modWorkspacePath: safeWorkspace, filesystemPath: safeWorkspace });
    try {
      const pvRawRes = await fetch(`${BASE}/api/agent/project/validate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${SESSION_TOKEN}`, 'Content-Type': 'application/json', 'x-workspace-id': WORKSPACE_ID, 'x-client-id': CLIENT_ID },
        body: JSON.stringify({ fromPath: valFixId, detail: 'full' }),
      });
      const pvRoleHeader = pvRawRes.headers.get('x-forge-validation-role') || '';
      const pvJson = await pvRawRes.json();
      const pvNullSafe = (pvJson?.flat || []).filter(f => f.code === 'expression-null-safe-exists');
      ok('project_validate_declares_source_static_authority_and_reports_null_safe_exists',
        pvRawRes.status === 200
        && pvRoleHeader.includes('source-static-only')
        && pvRoleHeader.includes('POST /api/agent/deploy-verify')
        && pvJson?.authority?.role === 'source-static-only'
        && pvJson?.authority?.supersededForDeployGate === true
        && pvJson?.authority?.canonicalDeploySurface === 'POST /api/agent/deploy-verify'
        && pvJson?.validationReceipt?.surface === 'project-validate'
        && pvJson?.validationReceipt?.canonicalForDeploy === false
        && pvJson?.validationReceipt?.deployAllowed === null
        && pvNullSafe.length === 1,
        `status=${pvRawRes.status} roleHeader=${pvRoleHeader} nullSafe=${pvNullSafe.length}`);

      const lastAfterPvOnly = await req('GET', `/api/agent/validation/last?modId=${valFixId}`, readKey);
      ok('validation_last_keeps_project_validate_isolated_from_canonical_deploy_slot',
        lastAfterPvOnly.status === 200
        && lastAfterPvOnly.json?.status === 'missing'
        && lastAfterPvOnly.json?.receipt === null
        && lastAfterPvOnly.json?.sourceValidation?.surface === 'project-validate'
        && lastAfterPvOnly.json?.sourceValidation?.canonicalForDeploy === false,
        `status=${lastAfterPvOnly.status} slotStatus=${lastAfterPvOnly.json?.status}`);

      // Import into workspace and run deploy-verify dryRun on broken candidate -> records canonical FAIL receipt.
      const valImp = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, { root: 'workspace', path: valFixId });
      await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
        workspace: valImp.json?.workspace,
        expectedVersion: (await req('GET', '/api/agent/workspace', SESSION_TOKEN)).json?.version,
      });
      const dryFail = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, { path: valFixId, autoReimport: true, dryRun: true });
      const lastFail = await req('GET', `/api/agent/validation/last?modId=${valFixId}`, readKey);
      ok('deploy_verify_dry_run_refusal_records_current_canonical_fail_receipt',
        dryFail.status === 200
        && dryFail.json?.ok === false
        && dryFail.json?.code === 'UNACCEPTED_MOD_FINDINGS'
        && dryFail.json?.validationReceipt?.surface === 'deploy-verify'
        && dryFail.json?.validationReceipt?.canonicalForDeploy === true
        && dryFail.json?.validationReceipt?.verdict === 'fail'
        && dryFail.json?.validationReceipt?.deployAllowed === false
        && dryFail.json?.validationReceipt?.errors >= 1
        && lastFail.status === 200
        && lastFail.json?.status === 'available'
        && lastFail.json?.receipt?.receiptHash === dryFail.json?.validationReceipt?.receiptHash
        && lastFail.json?.freshness?.status === 'current'
        && lastFail.json?.freshness?.current === true
        && typeof lastFail.json?.banner === 'string' && lastFail.json.banner.includes('FAIL for source '),
        `dryCode=${dryFail.json?.code} lastFresh=${lastFail.json?.freshness?.status}`);

      // Edit source file on disk -> receipt immediately becomes SUPERSEDED by exact candidate sourceHash without timestamp heuristics.
      fs.writeFileSync(path.join(valFixDir, 'md', 'main.xml'),
        '<?xml version="1.0"?><mdscript name="ValReceiptMain"><cues><cue name="Probe" instantiate="true"><conditions><event_game_started/></conditions><actions><set_value name="$cship" exact="player.ship"/><set_value name="$s" exact="if $cship? and $cship then 1 else 0"/></actions></cue></cues></mdscript>');
      const lastSuperseded = await req('GET', `/api/agent/validation/last?modId=${valFixId}`, readKey);
      ok('validation_last_marks_receipt_superseded_when_working_bytes_change',
        lastSuperseded.status === 200
        && lastSuperseded.json?.freshness?.status === 'superseded'
        && lastSuperseded.json?.freshness?.current === false
        && lastSuperseded.json?.freshness?.matchesCurrentSource === false
        && typeof lastSuperseded.json?.banner === 'string'
        && lastSuperseded.json.banner.includes('[SUPERSEDED by working source '),
        `fresh=${lastSuperseded.json?.freshness?.status} banner=${lastSuperseded.json?.banner}`);

      // Re-run deploy-verify dryRun on fixed candidate -> records canonical PASS receipt, current, and surfaces on /api/agent/status.
      const dryPass = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, { path: valFixId, autoReimport: true, dryRun: true });
      const lastPass = await req('GET', `/api/agent/validation/last?modId=${valFixId}`, readKey);
      capabilityResponses.set('validation.last.read', lastPass);
      const briefRes = await req('GET', `/api/agent/project/brief?fromPath=${valFixId}`, readKey);
      capabilityResponses.set('project.brief.read', briefRes);
      const proofRes = await req('GET', `/api/agent/proof?fromPath=${valFixId}`, readKey);
      capabilityResponses.set('project.proof.read', proofRes);
      const badBriefQuery = await req('GET', `/api/agent/project/brief?fromPath=${valFixId}&extra=1`, readKey);
      const badProofQuery = await req('GET', `/api/agent/proof?fromPath=${valFixId}&extra=1`, readKey);
      const badHistoryQuery = await req('GET', '/api/agent/history?limit=0', readKey);
      ok('project_brief_and_proof_capabilities_expose_live_mcp_inventory_and_reject_unknown_query',
        briefRes.status === 200
        && Array.isArray(briefRes.json?.input?.mcpTools)
        && ['list_action_history', 'get_compile_result', 'get_last_validation_verdict', 'get_mod_proof', 'get_agent_brief']
          .every(tool => briefRes.json.input.mcpTools.includes(tool))
        && typeof briefRes.json?.agentsMd === 'string' && briefRes.json.agentsMd.includes('`get_last_validation_verdict`')
        && proofRes.status === 200 && proofRes.json?.ok === true && proofRes.json?.workspaceId === WORKSPACE_ID
        && typeof proofRes.json?.markdown === 'string' && proofRes.json.markdown.includes('# Proof of state')
        && badBriefQuery.status === 400 && badBriefQuery.json?.code === 'CAPABILITY_INPUT_INVALID'
        && badProofQuery.status === 400 && badProofQuery.json?.code === 'CAPABILITY_INPUT_INVALID'
        && badHistoryQuery.status === 400 && badHistoryQuery.json?.code === 'CAPABILITY_INPUT_INVALID',
        JSON.stringify({ brief: briefRes.status, proof: proofRes.status, mcpCount: briefRes.json?.input?.mcpTools?.length }));
      const statusWithVal = await req('GET', '/api/agent/status', readKey);
      ok('deploy_verify_dry_run_pass_records_current_pass_receipt_and_status_projection',
        dryPass.status === 200
        && dryPass.json?.ok === true
        && dryPass.json?.validationReceipt?.verdict === 'pass'
        && dryPass.json?.validationReceipt?.deployAllowed === true
        && dryPass.json?.validationReceipt?.errors === 0
        && lastPass.status === 200
        && lastPass.json?.receipt?.verdict === 'pass'
        && lastPass.json?.receipt?.receiptHash === dryPass.json?.validationReceipt?.receiptHash
        && lastPass.json?.freshness?.status === 'current'
        && lastPass.json?.freshness?.current === true
        && typeof lastPass.json?.banner === 'string' && lastPass.json.banner.includes('PASS for source ')
        && statusWithVal.json?.lastValidation?.receipt?.receiptHash === dryPass.json?.validationReceipt?.receiptHash,
        `dryOk=${dryPass.json?.ok} fresh=${lastPass.json?.freshness?.status}`);

      const badHashQuery = await req('GET', `/api/agent/validation/last?modId=${valFixId}&sourceHash=not-a-sha256`, readKey);
      const callerMismatchQuery = await req('GET', `/api/agent/validation/last?modId=${valFixId}&sourceHash=${'f'.repeat(64)}`, readKey);
      ok('validation_last_validates_caller_source_hash_parameter',
        badHashQuery.status === 400 && badHashQuery.json?.code === 'VALIDATION_SOURCE_HASH_INVALID'
        && callerMismatchQuery.status === 200 && callerMismatchQuery.json?.freshness?.status === 'superseded'
        && callerMismatchQuery.json?.freshness?.basis === 'caller-source-hash',
        `bad=${badHashQuery.status} mismatch=${callerMismatchQuery.json?.freshness?.status}`);

      // Corrupt validation-receipts.json -> fails closed with 503 VALIDATION_RECEIPT_UNAVAILABLE, then restore.
      const receiptStorePath = path.join(dataDir, 'validation-receipts.json');
      const savedReceiptBytes = fs.readFileSync(receiptStorePath);
      fs.writeFileSync(receiptStorePath, '{corrupted', 'utf8');
      const lastCorrupt = await req('GET', `/api/agent/validation/last?modId=${valFixId}`, readKey);
      fs.writeFileSync(receiptStorePath, savedReceiptBytes);
      ok('validation_last_fails_closed_on_corrupt_receipt_store',
        lastCorrupt.status === 503 && lastCorrupt.json?.code === 'VALIDATION_RECEIPT_UNAVAILABLE',
        `status=${lastCorrupt.status} code=${lastCorrupt.json?.code}`);
    } finally {
      fs.rmSync(valFixDir, { recursive: true, force: true });
      await req('POST', '/api/schema/config', SESSION_TOKEN, deployedRolesConfig);
    }
  }

  // --- fs/write path containment and positive safe-root write ---
  const safeFilesystemConfig = await req('POST', '/api/schema/config', SESSION_TOKEN, { ...deployedRolesConfig, filesystemPath: safeWorkspace });
  ok('optional_safe_filesystem_root_saved', safeFilesystemConfig.status === 200, `status=${safeFilesystemConfig.status}`);
  const traversal = await req('POST', '/api/fs/write', SESSION_TOKEN, { path: '../../../../etc/passwd_x4_route_test', content: 'x' });
  ok('fs_write_traversal_rejected', traversal.status === 400 || traversal.status === 403, `status=${traversal.status}`);
  const safeWrite = await req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'fixture/readme.txt', content: 'safe' });
  ok('fs_write_inside_isolated_workspace_accepted', safeWrite.status === 200 && fs.readFileSync(path.join(safeWorkspace, 'fixture', 'readme.txt'), 'utf8') === 'safe', `status=${safeWrite.status}`);
  const snapshotTraversal = await req('POST', '/api/fs/snapshot', SESSION_TOKEN, { modId: '../outside', workspace: { id: 'fixture', name: 'fixture' } });
  ok('snapshot_modid_traversal_rejected', snapshotTraversal.status === 403, `status=${snapshotTraversal.status}`);
  const linkedLive = path.join(safeWorkspace, 'linked-live');
  fs.symlinkSync(liveExtensions, linkedLive, 'junction');
  const junctionWrite = await req('POST', '/api/fs/write', SESSION_TOKEN, { path: 'linked-live/junction-write.txt', content: 'blocked' });
  ok('fs_write_junction_escape_rejected', junctionWrite.status === 403, `status=${junctionWrite.status}`);
  const junctionList = await req('GET', `/api/fs/list?root=filesystem&depth=1&path=${encodeURIComponent('linked-live')}`, SESSION_TOKEN);
  ok('project_list_shallow_junction_escape_rejected', junctionList.status === 403, `status=${junctionList.status}`);
  ok('junction_escape_did_not_touch_game', !fs.existsSync(path.join(liveExtensions, 'junction-write.txt')));
  const restoredDeployedRoles = await req('POST', '/api/schema/config', SESSION_TOKEN, deployedRolesConfig);
  ok('deployed_roles_restored_after_fs_tests', restoredDeployedRoles.status === 200, `status=${restoredDeployedRoles.status}`);

  // Continuous authoring uses /compile as the same full-project referee as agents/deploy.
  // An unsaved editor buffer overlays the generated manifest without writing to disk.
  const liveCompile = await req('POST', '/api/agent/compile', SESSION_TOKEN, {
    workspace: { id: 'fixture', name: 'fixture', nodes: [], links: [], uiWidgets: [] },
    fileOverrides: {
      'md/fixture.xml': '<?xml version="1.0"?><mdscript name="fixture"><cues><cue name="Root"><actions><set_value name="$x" exact="$faction.noexist"/></actions></cue></cues></mdscript>',
    },
  });
  ok('compile_runs_full_project_validator', liveCompile.status === 200
    && liveCompile.json?.validation?.scope === 'full-project'
    && liveCompile.json.validation.inputs?.sourceHashScope === 'project-validation-inputs-v1'
    && /^[a-f0-9]{64}$/.test(liveCompile.json.validation.inputs?.sourceHash || '')
    && liveCompile.json.validation.inputs?.overrideFiles === 1, `status=${liveCompile.status} scope=${liveCompile.json?.validation?.scope}`);
  ok('compile_live_buffer_reports_unknown_scriptproperty', liveCompile.json?.diagnostics?.some((d) => d.code === 'scriptproperty.unknown' && d.filePath === 'md/fixture.xml'), JSON.stringify(liveCompile.json?.diagnostics || []));
  ok('compile_never_reports_false_clean_when_schema_unavailable', liveCompile.json?.diagnostics?.some((d) => d.code === 'validation.md_schema_unavailable' && d.severity === 'warning'));
  const nestedCompileWorkspace = { id: 'fixture', name: 'fixture', nodes: [], links: [], uiWidgets: [] };
  const nestedCompilePath = 'md/fixture.xml';
  const nestedCompileWorkspaceBefore = regularTreeHash(safeWorkspace);
  const nestedCompileGood = await req('POST', '/api/agent/compile', SESSION_TOKEN, {
    workspace: nestedCompileWorkspace,
    fileOverrides: {
      [nestedCompilePath]: '<?xml version="1.0"?><mdscript name="fixture"><cues><cue name="Root"><actions><set_value name="$x" exact="$pship2.cargo.free.all?"/></actions></cue></cues></mdscript>',
    },
  });
  const nestedCompileGoodDiagnostics = (nestedCompileGood.json?.diagnostics || [])
    .filter((d) => d.filePath === nestedCompilePath);
  ok('compile_nested_scriptproperty_valid_chain_is_clean',
    nestedCompileGood.status === 200
      && nestedCompileGood.json?.validation?.scope === 'full-project'
      && nestedCompileGoodDiagnostics.filter((d) => ['scriptproperty.unknown', 'scriptproperty.requires_subselector'].includes(d.code)).length === 0,
    JSON.stringify(nestedCompileGoodDiagnostics));
  ok('compile_nested_valid_overlay_preserves_schema_unavailable_warning',
    nestedCompileGoodDiagnostics.some((d) => d.code === 'validation.md_schema_unavailable' && d.severity === 'warning'),
    JSON.stringify(nestedCompileGoodDiagnostics));
  ok('compile_nested_valid_overlay_is_read_only', regularTreeHash(safeWorkspace) === nestedCompileWorkspaceBefore);
  const nestedCompileUnknown = await req('POST', '/api/agent/compile', SESSION_TOKEN, {
    workspace: nestedCompileWorkspace,
    fileOverrides: {
      [nestedCompilePath]: '<?xml version="1.0"?><mdscript name="fixture"><cues><cue name="Root"><actions><set_value name="$x" exact="$pship2.cargo.notreal"/></actions></cue></cues></mdscript>',
    },
  });
  const nestedCompileUnknownDiagnostics = (nestedCompileUnknown.json?.diagnostics || [])
    .filter((d) => d.filePath === nestedCompilePath);
  const nestedCompileUnknownScriptPropertyDiagnostics = nestedCompileUnknownDiagnostics
    .filter((d) => d.code?.startsWith('scriptproperty.'));
  const nestedCompileUnknownFinding = nestedCompileUnknownScriptPropertyDiagnostics[0];
  ok('compile_nested_scriptproperty_unknown_chain_is_unknown',
    nestedCompileUnknown.status === 200
      && nestedCompileUnknown.json?.validation?.scope === 'full-project'
      && nestedCompileUnknownScriptPropertyDiagnostics.length === 1
      && nestedCompileUnknownFinding?.code === 'scriptproperty.unknown'
      && /segment "notreal"/.test(String(nestedCompileUnknownFinding?.message || ''))
      && nestedCompileUnknownFinding?.sourceRef?.label === '$pship2.cargo.notreal',
    JSON.stringify(nestedCompileUnknownDiagnostics));
  ok('compile_nested_unknown_overlay_preserves_schema_unavailable_warning',
    nestedCompileUnknownDiagnostics.some((d) => d.code === 'validation.md_schema_unavailable' && d.severity === 'warning'),
    JSON.stringify(nestedCompileUnknownDiagnostics));
  ok('compile_nested_unknown_overlay_is_read_only', regularTreeHash(safeWorkspace) === nestedCompileWorkspaceBefore);
  const unsafeOverride = await req('POST', '/api/agent/compile', SESSION_TOKEN, {
    workspace: { id: 'fixture', name: 'fixture', nodes: [], links: [], uiWidgets: [] },
    fileOverrides: { '../escape.xml': '<mdscript/>' },
  });
  ok('compile_live_buffer_traversal_rejected', unsafeOverride.status === 400, `status=${unsafeOverride.status}`);
  const windowsAbsoluteOverride = await req('POST', '/api/agent/compile', SESSION_TOKEN, {
    workspace: { id: 'fixture', name: 'fixture', nodes: [], links: [], uiWidgets: [] },
    fileOverrides: { 'C:/escape.xml': '<mdscript/>' },
  });
  ok('compile_live_buffer_windows_absolute_path_rejected', windowsAbsoluteOverride.status === 400, `status=${windowsAbsoluteOverride.status}`);
  const undeclaredCompileInput = await req('POST', '/api/agent/compile', SESSION_TOKEN, { unexpected: true });
  ok('compile_rejects_undeclared_top_level_input',
    isProjectInputRefusal(undeclaredCompileInput) &&
    undeclaredCompileInput.json.error === 'Body has unknown fields: unexpected.',
    JSON.stringify(undeclaredCompileInput.json || {}));
  const nonObjectCompileBody = await req('POST', '/api/agent/compile', SESSION_TOKEN, [], { workspaceId: 'ws_missing_compile_precedence' });
  ok('compile_rejects_non_object_body_before_workspace_authority',
    isProjectInputRefusal(nonObjectCompileBody) &&
    nonObjectCompileBody.json.error === 'Body must be a JSON object.',
    JSON.stringify(nonObjectCompileBody.json || {}));
  const nonObjectCompileWorkspace = await req('POST', '/api/agent/compile', SESSION_TOKEN, { workspace: 'invalid' });
  ok('compile_rejects_non_object_inline_workspace',
    isProjectInputRefusal(nonObjectCompileWorkspace) &&
    nonObjectCompileWorkspace.json.error === 'workspace must be a JSON object.',
    JSON.stringify(nonObjectCompileWorkspace.json || {}));
  const invalidOverrideBeforeAuthority = await req('POST', '/api/agent/compile', SESSION_TOKEN,
    { fileOverrides: { 'md/fixture.xml': 42 } }, { workspaceId: 'ws_missing_compile_precedence' });
  ok('compile_rejects_malformed_override_before_workspace_authority',
    invalidOverrideBeforeAuthority.status === 400 && invalidOverrideBeforeAuthority.json?.code === 'CAPABILITY_INPUT_INVALID' &&
    /content must be a string/i.test(String(invalidOverrideBeforeAuthority.json?.error || '')),
    JSON.stringify(invalidOverrideBeforeAuthority.json || {}));
  const nonStringOverride = await req('POST', '/api/agent/compile', SESSION_TOKEN, {
    workspace: { id: 'fixture', name: 'fixture', nodes: [], links: [], uiWidgets: [] },
    fileOverrides: { 'md/fixture.xml': 42 },
  });
  ok('compile_rejects_non_string_override_content',
    nonStringOverride.status === 400 && /content must be a string/i.test(String(nonStringOverride.json?.error || '')),
    JSON.stringify(nonStringOverride.json || {}));

  const workspaceTextAddress = { workspaceId: distinctStudioWorkspaceId };
  const workspaceTextSeed = await req('GET', '/api/agent/workspace', SESSION_TOKEN, undefined, workspaceTextAddress);
  const workspaceTextSaved = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
    workspace: { ...workspaceTextSeed.json?.workspace, tFiles: [{
      languageId: '44', fileName: 'route-L044.xml',
      pages: [{ id: '926401', items: [{ id: '1', value: 'Route workspace' }] }],
    }] },
    expectedHead: workspaceTextSeed.json?.workspaceHash,
    expectedSnapshotHash: workspaceTextSeed.json?.snapshotHash,
  }, workspaceTextAddress);
  const textHistoryLedger = path.join(dataDir, 'history', 'ledger.jsonl');
  const textHistoryBytes = () => fs.existsSync(textHistoryLedger) ? fs.readFileSync(textHistoryLedger) : Buffer.alloc(0);
  const beforeWorkspaceText = await req('GET', '/api/agent/workspace', SESSION_TOKEN, undefined, workspaceTextAddress);
  const beforeTextHistory = textHistoryBytes();
  const beforeTextReceipts = stableStringify(actionReceiptFiles());
  const savedWorkspaceLookup = await lookupWithoutOperation(SESSION_TOKEN, { ...textLookupInput, scope: 'workspace' }, workspaceTextAddress);
  const afterWorkspaceText = await req('GET', '/api/agent/workspace', SESSION_TOKEN, undefined, workspaceTextAddress);
  ok('text_lookup_reads_the_addressed_saved_workspace_without_a_history_entry',
    workspaceTextSaved.status === 200 && savedWorkspaceLookup.status === 200 && savedWorkspaceLookup.json?.status === 'found'
      && savedWorkspaceLookup.json?.text === 'Route workspace' && savedWorkspaceLookup.json?.source?.file === 't/route-L044.xml'
      && savedWorkspaceLookup.json?.source?.representation === 'generated'
      && beforeWorkspaceText.status === 200 && afterWorkspaceText.status === 200
      && afterWorkspaceText.json?.workspaceHash === beforeWorkspaceText.json?.workspaceHash
      && afterWorkspaceText.json?.snapshotHash === beforeWorkspaceText.json?.snapshotHash
      && beforeTextHistory.equals(textHistoryBytes()) && beforeTextReceipts === stableStringify(actionReceiptFiles()),
    JSON.stringify({
      save: workspaceTextSaved.status, lookup: savedWorkspaceLookup.status, receiptListUnchanged: beforeTextReceipts === stableStringify(actionReceiptFiles()),
      before: beforeWorkspaceText.status, after: afterWorkspaceText.status, historyUnchanged: beforeTextHistory.equals(textHistoryBytes()),
      lookupStatus: savedWorkspaceLookup.json?.status, lookupSource: savedWorkspaceLookup.json?.source,
    }));

  let workspaceTextPatchBase = afterWorkspaceText;
  for (const [name, includeInBuild] of [['disabled', false], ['active', true]]) {
    const translationPatch = {
      id: 'route-text-patch', action: 'replace', targetFile: 't/route-L044.xml',
      sel: '/language/page/t', content: '<t id="1">Patched workspace</t>', note: '', includeInBuild,
    };
    const saved = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
      workspace: {
        ...workspaceTextPatchBase.json?.workspace,
        compileSettings: { ...workspaceTextPatchBase.json?.workspace?.compileSettings, patches: true },
        xmlPatches: [translationPatch],
      },
      expectedHead: workspaceTextPatchBase.json?.workspaceHash,
      expectedSnapshotHash: workspaceTextPatchBase.json?.snapshotHash,
    }, workspaceTextAddress);
    workspaceTextPatchBase = await req('GET', '/api/agent/workspace', SESSION_TOKEN, undefined, workspaceTextAddress);
    const lookup = await lookupWithoutOperation(SESSION_TOKEN, { ...textLookupInput, scope: 'workspace' }, workspaceTextAddress);
    ok(`text_lookup_respects_${name}_selected_locale_patch`,
      saved.status === 200 && workspaceTextPatchBase.status === 200
        && workspaceTextPatchBase.json?.workspace?.xmlPatches?.some(patch => patch.id === translationPatch.id
          && patch.targetFile === translationPatch.targetFile && patch.includeInBuild === includeInBuild)
        && lookup.status === 200 && (includeInBuild
          ? lookup.json?.status === 'unavailable' && lookup.json?.reason === 'incomplete-coverage'
          : lookup.json?.status === 'found' && lookup.json?.text === 'Route workspace'));
  }

  for (const originalPath of ['T/route-L044.xml', 't/route-L044.xml']) {
    const source = '<language id="44"><page id="926401"><t id="1">Original workspace</t></page></language>';
    const saved = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
      workspace: {
        ...workspaceTextPatchBase.json?.workspace, xmlPatches: [],
        originalFiles: [{ path: originalPath, kind: 'tfile', content: source }],
      },
      expectedHead: workspaceTextPatchBase.json?.workspaceHash,
      expectedSnapshotHash: workspaceTextPatchBase.json?.snapshotHash,
    }, workspaceTextAddress);
    workspaceTextPatchBase = await req('GET', '/api/agent/workspace', SESSION_TOKEN, undefined, workspaceTextAddress);
    const lookup = await lookupWithoutOperation(SESSION_TOKEN, { ...textLookupInput, scope: 'workspace' }, workspaceTextAddress);
    const samePath = originalPath === 't/route-L044.xml';
    ok('text_lookup_' + (samePath ? 'restores_exact_original_path' : 'ignores_case_only_original_alias'),
      saved.status === 200 && workspaceTextPatchBase.json?.workspace?.originalFiles?.[0]?.path === originalPath
        && lookup.status === 200 && lookup.json?.status === 'found'
        && lookup.json?.text === (samePath ? 'Original workspace' : 'Route workspace')
        && lookup.json?.source?.representation === (samePath ? 'source' : 'generated'),
      JSON.stringify({ save: saved.status, originalPath, result: lookup.json }));
  }

  // --- #96 SCOPED CONFIGURATION OPERATIONS (EXPLICIT GRANT + OWNER APPROVAL + CAS) ---
  {
    const presetConfigDenied = await req('GET', '/api/agent/configuration', deployKey);
    ok('preset_deploy_key_denied_configuration_without_explicit_grant',
      presetConfigDenied.status === 403 && presetConfigDenied.json?.authorityCode === 'CAPABILITY_NOT_GRANTED',
      JSON.stringify(presetConfigDenied.json || {}));

    const cfgIdentities = [
      'configuration.access.request@2',
      'configuration.access.status@1',
      'configuration.apply@1',
      'configuration.preview@2',
      'configuration.read@2',
      'configuration.status@2',
    ];
    const cfgMint = await mkKey('write', {
      label: 'route-int-config-agent',
      authorityMode: 'exact',
      capabilityIdentities: cfgIdentities,
      allowedEffects: ['read', 'analyze', 'audit-write', 'audit-retention-delete', 'filesystem-write'],
    });
    const cfgKey = cfgMint.token;
    ok('explicit_configuration_key_minted', cfgMint.response.status === 200 && typeof cfgKey === 'string', JSON.stringify(cfgMint.response.json || {}));

    const ungrantedRead = await req('GET', '/api/agent/configuration', cfgKey);
    const cfgInstance = ungrantedRead.json?.instance;
    ok('ungranted_configuration_read_returns_instance_and_approval_workflow',
      ungrantedRead.status === 403
        && ungrantedRead.json?.code === 'CONFIGURATION_GRANT_REQUIRED'
        && typeof cfgInstance?.profileId === 'string'
        && ungrantedRead.json?.approvalWorkflow?.requestEndpoint === 'POST /api/agent/configuration/access/request',
      JSON.stringify(ungrantedRead.json || {}));

    const accessReq = await req('POST', '/api/agent/configuration/access/request', cfgKey, {
      instance: cfgInstance,
      operationId: 'route-int-cfg-access-01',
      fields: ['deployFormat', 'modWorkspacePath'],
      roots: { modWorkspacePath: [safeWorkspace] },
      durationMs: 600_000,
      restartPolicy: 'same-profile',
    });
    capabilityResponses.set('configuration.access.request', accessReq);
    ok('configuration_access_request_creates_pending_entry',
      accessReq.status === 200 && accessReq.json?.state === 'pending' && typeof accessReq.json?.requestId === 'string',
      JSON.stringify(accessReq.json || {}));

    const selfApproveDenied = await req('POST', '/api/agent/keys/configuration-access/decision', cfgKey, {
      requestId: accessReq.json?.requestId,
      approve: true,
      instance: cfgInstance,
    });
    ok('configuration_agent_cannot_self_approve', selfApproveDenied.status === 403, JSON.stringify(selfApproveDenied.json || {}));

    const ownerApprove = await req('POST', '/api/agent/keys/configuration-access/decision', SESSION_TOKEN, {
      requestId: accessReq.json?.requestId,
      approve: true,
      instance: cfgInstance,
    });
    ok('studio_owner_approves_configuration_access_with_receipt',
      ownerApprove.status === 200 && ownerApprove.json?.state === 'approved' && typeof ownerApprove.json?.receiptId === 'string',
      JSON.stringify(ownerApprove.json || {}));

    const accessStatus = await req('GET', '/api/agent/configuration/access?operationId=route-int-cfg-access-01', cfgKey);
    capabilityResponses.set('configuration.access.status', accessStatus);
    ok('configuration_access_status_reflects_approved_grant',
      accessStatus.status === 200 && accessStatus.json?.state === 'approved' && accessStatus.json?.receiptId === ownerApprove.json?.receiptId,
      JSON.stringify(accessStatus.json || {}));

    const cfgRead = await req('GET', '/api/agent/configuration', cfgKey);
    capabilityResponses.set('configuration.read', cfgRead);
    ok('configuration_read_exposes_allowlisted_fields_without_secrets',
      cfgRead.status === 200
        && cfgRead.json?.success === true
        && typeof cfgRead.json?.revision === 'string'
        && !JSON.stringify(cfgRead.json).includes(SESSION_TOKEN),
      JSON.stringify(cfgRead.json || {}));

    const previousFormat = cfgRead.json?.effective?.deployFormat || 'loose';
    const nextFormat = previousFormat === 'catalog' ? 'loose' : 'catalog';
    const cfgPreview = await req('POST', '/api/agent/configuration/preview', cfgKey, {
      instance: cfgInstance,
      revision: cfgRead.json?.revision,
      operationId: 'route-int-cfg-change-01',
      patch: { deployFormat: nextFormat },
    });
    capabilityResponses.set('configuration.preview', cfgPreview);
    ok('configuration_preview_stages_revision_bound_proposal',
      cfgPreview.status === 200 && cfgPreview.json?.success === true && typeof cfgPreview.json?.proposalId === 'string',
      JSON.stringify(cfgPreview.json || {}));

    const cfgApply = await req('POST', '/api/agent/configuration/apply', cfgKey, {
      instance: cfgInstance,
      proposalId: cfgPreview.json?.proposalId,
      operationId: 'route-int-cfg-change-01',
    });
    capabilityResponses.set('configuration.apply', cfgApply);
    ok('configuration_apply_commits_and_records_receipt',
      cfgApply.status === 200 && cfgApply.json?.saved === true && cfgApply.json?.receiptStatus === 'committed',
      JSON.stringify(cfgApply.json || {}));

    const cfgOpStatus = await req('GET', '/api/agent/configuration/status?operationId=route-int-cfg-change-01', cfgKey);
    capabilityResponses.set('configuration.status', cfgOpStatus);
    ok('configuration_operation_status_returns_recovery_patch',
      cfgOpStatus.status === 200 && cfgOpStatus.json?.saved === true && cfgOpStatus.json?.recoveryPatch?.deployFormat === previousFormat,
      JSON.stringify(cfgOpStatus.json || {}));

    // Restore original format cleanly through a second preview/apply
    const restoreRead = await req('GET', '/api/agent/configuration', cfgKey);
    const restorePreview = await req('POST', '/api/agent/configuration/preview', cfgKey, {
      instance: cfgInstance,
      revision: restoreRead.json?.revision,
      operationId: 'route-int-cfg-restore-02',
      patch: { deployFormat: previousFormat },
    });
    const restoreApply = await req('POST', '/api/agent/configuration/apply', cfgKey, {
      instance: cfgInstance,
      proposalId: restorePreview.json?.proposalId,
      operationId: 'route-int-cfg-restore-02',
    });
    ok('configuration_restore_returns_to_prior_deploy_format',
      restoreApply.status === 200 && restoreApply.json?.saved === true,
      JSON.stringify(restoreApply.json || {}));
  }

  // --- #19 P3 CURATED NATIVE DEPLOY CAPABILITIES (EXPLICIT GRANT + PREVIEW/APPLY/STATUS/UNDO) ---
  {
    const presetDeployDenied = await req('POST', '/api/agent/deploy-verify/preview', deployKey, { path: 'route_int_curated_deploy' });
    ok('preset_deploy_key_denied_curated_deploy_without_explicit_grant',
      presetDeployDenied.status === 403 && presetDeployDenied.json?.authorityCode === 'CAPABILITY_NOT_GRANTED',
      JSON.stringify(presetDeployDenied.json || {}));

    const curatedModId = 'route_int_curated_deploy';
    const curatedModDir = path.join(safeWorkspace, curatedModId);
    const curatedClientId = 'client_routeint_curated_deploy';
    fs.mkdirSync(path.join(curatedModDir, 'md'), { recursive: true });
    fs.writeFileSync(path.join(curatedModDir, 'content.xml'),
      `<content id="${curatedModId}" name="Route Curated Deploy" author="ForgeQA" version="100" date="2026-11-23"/>\n`);
    fs.writeFileSync(path.join(curatedModDir, 'md', 'main.xml'),
      '<mdscript name="RouteCuratedMain"><cues><cue name="Boot"><conditions><event_game_loaded/></conditions><actions><debug_text text="\'ready\'"/></actions></cue></cues></mdscript>\n');
    try {
      const createdWs = await req('POST', '/api/agent/workspaces', SESSION_TOKEN, {
        clientId: curatedClientId,
        name: curatedModId,
      }, { clientId: curatedClientId, operationId: 'route-int-curated-ws-create' });
      const curatedWsId = createdWs.json?.workspaceId;
      const importedMod = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, {
        path: curatedModId,
        root: 'workspace',
      }, { workspaceId: curatedWsId, clientId: curatedClientId });
      await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
        workspace: importedMod.json?.workspace,
        expectedVersion: createdWs.json?.version,
        expectedHead: createdWs.json?.workspaceHash,
        expectedSnapshotHash: createdWs.json?.snapshotHash,
      }, { workspaceId: curatedWsId, clientId: curatedClientId, operationId: 'route-int-curated-ws-bind' });

      const curatedDeployMintResponse = await req('POST', '/api/agent/keys', SESSION_TOKEN, {
        label: 'route-int-curated-deploy-agent',
        scope: 'deploy',
        ttl: '1h',
        authorityMode: 'exact',
        capabilityIdentities: ['deploy.apply@1', 'deploy.preview@1', 'deploy.status@1', 'deploy.undo@1'],
        allowedEffects: ['read', 'analyze', 'audit-write', 'audit-retention-delete', 'filesystem-write', 'deploy', 'delete'],
      }, { workspaceId: curatedWsId, clientId: curatedClientId });
      const curatedDeployKey = curatedDeployMintResponse.json && (curatedDeployMintResponse.json.token || curatedDeployMintResponse.json.key);
      ok('explicit_curated_deploy_key_minted',
        curatedDeployMintResponse.status === 200 && typeof curatedDeployKey === 'string',
        JSON.stringify(curatedDeployMintResponse.json || {}));

      const curatedAddress = { workspaceId: curatedWsId };
      const deployPreview = await req('POST', '/api/agent/deploy-verify/preview', curatedDeployKey, {
        path: curatedModId,
        root: 'workspace',
        deployFormat: 'loose',
        detail: 'compact',
      }, curatedAddress);
      capabilityResponses.set('deploy.preview', deployPreview);
      ok('curated_deploy_preview_stages_identities_without_writing',
        deployPreview.status === 200 && deployPreview.json?.ok === true && deployPreview.json?.dryRun === true
          && deployPreview.json?.targetFingerprint === 'absent'
          && !fs.existsSync(path.join(gameRoot, 'extensions', curatedModId)),
        JSON.stringify(deployPreview.json || {}));

      const deployOpId = 'route-int-curated-deploy-01';
      const deployApplyMismatch = await req('POST', '/api/agent/deploy-verify/apply', curatedDeployKey, {
        operationId: deployOpId,
        path: curatedModId,
        root: 'workspace',
        deployFormat: 'loose',
        detail: 'compact',
        expectedModId: deployPreview.json?.modId,
        expectedSourceHash: deployPreview.json?.sourceHash,
        expectedArtifactHash: deployPreview.json?.artifactHash,
        expectedBindingHash: deployPreview.json?.bindingHash,
        expectedTargetFingerprint: deployPreview.json?.targetFingerprint,
      }, { ...curatedAddress, operationId: 'route-int-mismatched-header-op' });
      ok('curated_deploy_apply_refuses_mismatched_operation_id_header',
        deployApplyMismatch.status === 400 && deployApplyMismatch.json?.code === 'DEPLOY_OPERATION_INPUT_INVALID'
          && !fs.existsSync(path.join(gameRoot, 'extensions', curatedModId)),
        JSON.stringify(deployApplyMismatch.json || {}));

      const deployApply = await req('POST', '/api/agent/deploy-verify/apply', curatedDeployKey, {
        operationId: deployOpId,
        path: curatedModId,
        root: 'workspace',
        deployFormat: 'loose',
        detail: 'compact',
        expectedModId: deployPreview.json?.modId,
        expectedSourceHash: deployPreview.json?.sourceHash,
        expectedArtifactHash: deployPreview.json?.artifactHash,
        expectedBindingHash: deployPreview.json?.bindingHash,
        expectedTargetFingerprint: deployPreview.json?.targetFingerprint,
      }, { ...curatedAddress, operationId: null });
      capabilityResponses.set('deploy.apply', deployApply);
      ok('curated_deploy_apply_commits_bytes_and_receipt',
        deployApply.status === 200 && deployApply.json?.ok === true && deployApply.json?.bytesConfirmed === true
          && deployApply.json?.deployRecord?.status === 'committed'
          && typeof deployApply.json?.recovery?.id === 'string'
          && fs.existsSync(path.join(gameRoot, 'extensions', curatedModId, 'content.xml')),
        JSON.stringify(deployApply.json || {}));

      const deployStatus = await req(
        'GET',
        `/api/agent/deploy-verify/status?deployOperationId=${deployOpId}&inspectDeployTarget=managed&inspectDeployEffect=1`,
        curatedDeployKey,
        undefined,
        curatedAddress,
      );
      capabilityResponses.set('deploy.status', deployStatus);
      ok('curated_deploy_status_reports_managed_outputs_and_effect',
        deployStatus.status === 200 && deployStatus.json?.ok === true && deployStatus.json?.outcome === 'committed'
          && deployStatus.json?.managedObservation?.state === 'matches-committed'
          && deployStatus.json?.effectReport?.status === 'available',
        JSON.stringify(deployStatus.json || {}));

      const deployUndo = await req('POST', '/api/agent/deploy-verify/undo', curatedDeployKey, {
        deployOperationId: deployOpId,
      }, curatedAddress);
      capabilityResponses.set('deploy.undo', deployUndo);
      ok('curated_deploy_undo_restores_absent_pre_state_once',
        deployUndo.status === 200 && deployUndo.json?.ok === true
          && deployUndo.json?.restoredFingerprint === 'absent'
          && !fs.existsSync(path.join(gameRoot, 'extensions', curatedModId)),
        JSON.stringify(deployUndo.json || {}));
    } finally {
      fs.rmSync(curatedModDir, { recursive: true, force: true });
      fs.rmSync(path.join(gameRoot, 'extensions', curatedModId), { recursive: true, force: true });
    }
  }

  // --- #19 P4 SLICE 2: REFERENCE CORPUS, OBJECT INDEX, XML DIFF SIMULATION & LOG DIAGNOSE CAPABILITIES ---
  {
    const refStatusAnon = await req('GET', '/api/agent/reference/status', null);
    const refStatusRead = await req('GET', '/api/agent/reference/status', readKey);
    capabilityResponses.set('reference.status.read', refStatusRead);
    ok('agent_reference_status_requires_auth_and_redacts_host_roots',
      refStatusAnon.status === 401
        && refStatusRead.status === 200
        && refStatusRead.json?.available === true
        && refStatusRead.json?.root === undefined
        && refStatusRead.json?.manifest?.root === undefined,
      JSON.stringify({ anon: refStatusAnon.status, status: refStatusRead.status, body: refStatusRead.json }));

    const refFileRead = await req('GET', '/api/agent/reference/effective-file?path=libraries%2Ffactions.xml', readKey);
    capabilityResponses.set('reference.file.read', refFileRead);
    const refFileBadQuery = await req('GET', '/api/agent/reference/effective-file?path=libraries%2Ffactions.xml&unexpected=1', readKey);
    ok('agent_reference_effective_file_redacts_root_and_rejects_unknown_query',
      refFileRead.status === 200
        && refFileRead.json?.available === true
        && refFileRead.json?.complete === true
        && refFileRead.json?.root === undefined
        && typeof refFileRead.json?.content === 'string'
        && refFileBadQuery.status === 400 && refFileBadQuery.json?.code === 'CAPABILITY_INPUT_INVALID',
      JSON.stringify({ status: refFileRead.status, bad: refFileBadQuery.status }));

    const refSuggestRead = await req('GET', '/api/agent/reference/suggest?kind=faction&q=route&limit=10', readKey);
    capabilityResponses.set('reference.suggest', refSuggestRead);
    const refSuggestBad = await req('GET', '/api/agent/reference/suggest?kind=faction', readKey);
    ok('agent_reference_suggest_returns_ranked_symbols_and_validates_inputs',
      refSuggestRead.status === 200
        && Array.isArray(refSuggestRead.json?.items)
        && refSuggestRead.json.items.some(item => item.label === 'routefixture')
        && refSuggestBad.status === 400 && refSuggestBad.json?.code === 'CAPABILITY_INPUT_INVALID',
      JSON.stringify({ status: refSuggestRead.status, bad: refSuggestBad.status }));

    const objIndexRead = await req('GET', '/api/agent/object-index?q=route&kind=all&limit=25', readKey);
    capabilityResponses.set('reference.objects.search', objIndexRead);
    const objIndexBad = await req('GET', '/api/agent/object-index?limit=501', readKey);
    ok('agent_object_index_returns_bounded_items_and_rejects_oversize_limit',
      objIndexRead.status === 200
        && Array.isArray(objIndexRead.json?.items)
        && objIndexBad.status === 400 && objIndexBad.json?.code === 'CAPABILITY_INPUT_INVALID',
      JSON.stringify({ status: objIndexRead.status, bad: objIndexBad.status }));

    const simDiffRead = await req('POST', '/api/agent/reference/simulate-diff', readKey, {
      path: 'libraries/factions.xml',
      content: '<diff><add sel="/factions"><faction id="simulated_faction" name="Simulated"/></add></diff>',
    }, { operationId: null });
    capabilityResponses.set('patch.diff.simulate', simDiffRead);
    const simDiffBad = await req('POST', '/api/agent/reference/simulate-diff', readKey, {
      path: 'libraries/factions.xml',
      content: '<diff/>',
      unexpected: true,
    }, { operationId: null });
    ok('agent_simulate_diff_applies_in_memory_and_rejects_undeclared_fields',
      simDiffRead.status === 200
        && simDiffRead.json?.ok === true
        && simDiffRead.json?.operations?.[0]?.applied === true
        && simDiffBad.status === 400 && simDiffBad.json?.code === 'CAPABILITY_INPUT_INVALID',
      JSON.stringify({ status: simDiffRead.status, bad: simDiffBad.status }));

    const logDiagRead = await req('POST', '/api/agent/log-diagnose', readKey, {
      modId: 'x4_ai_influence',
      tail: '[=ERROR=] 42.0 [AICHAT][NEG] Viv Otani cannot sign for routefixture while delivering 200 routeware\n',
    }, { operationId: null });
    capabilityResponses.set('runtime.log.diagnose', logDiagRead);
    ok('agent_log_diagnose_read_key_returns_structured_diagnosis',
      logDiagRead.status === 200
        && Array.isArray(logDiagRead.json?.modIds)
        && typeof logDiagRead.json?.diagnosis === 'object',
      JSON.stringify({ status: logDiagRead.status }));
  }

  // --- #19 P4 SLICE 3: EXPLICIT-GRANT SOURCE FILES, REVERT, BULK TRANSFORM & MOD-FOLDER IMPORT/DRIFT ---
  {
    const presetFilesDenied = await req('GET', '/api/agent/files/list?root=workspace', deployKey);
    ok('preset_deploy_key_denied_curated_files_without_explicit_grant',
      presetFilesDenied.status === 403 && presetFilesDenied.json?.authorityCode === 'CAPABILITY_NOT_GRANTED',
      JSON.stringify(presetFilesDenied.json || {}));

    const slice3ModId = 'route_int_slice3_mod';
    const slice3ModDir = path.join(safeWorkspace, slice3ModId);
    const slice3ClientId = 'client_routeint_slice3';
    fs.mkdirSync(path.join(slice3ModDir, 'md'), { recursive: true });
    fs.writeFileSync(path.join(slice3ModDir, 'content.xml'),
      `<content id="${slice3ModId}" name="Route Slice 3 Mod" author="ForgeQA" version="100" date="2026-11-24"/>\n`);
    const slice3InitialMd = '<mdscript name="RouteSlice3Main"><cues><cue name="Boot"><conditions><event_game_loaded/></conditions><actions><debug_text text="\'v1\'"/></actions></cue></cues></mdscript>\n';
    fs.writeFileSync(path.join(slice3ModDir, 'md', 'main.xml'), slice3InitialMd);

    try {
      const slice3CreateWs = await req('POST', '/api/agent/workspaces', SESSION_TOKEN, {
        clientId: slice3ClientId,
        name: slice3ModId,
      }, { clientId: slice3ClientId });
      const slice3WsId = slice3CreateWs.json?.workspaceId;
      const slice3Address = { workspaceId: slice3WsId };

      const slice3Mint = await req('POST', '/api/agent/keys', SESSION_TOKEN, {
        label: 'route-int-slice3-explicit',
        scope: 'deploy',
        ttl: '1h',
        authorityMode: 'exact',
        capabilityIdentities: [
          'bulk.transform.apply@1',
          'bulk.transform.preview@1',
          'files.delete@1',
          'files.delete.dir@1',
          'files.inventory.read@1',
          'files.list@1',
          'files.read@1',
          'files.restore@2',
          'files.scaffold@1',
          'files.write@2',
          'history.list@2',
          'history.revert@2',
          'workspace.mod.drift@1',
          'workspace.mod.import@1',
        ],
        allowedEffects: [
          'read', 'analyze', 'audit-write', 'audit-retention-delete',
          'workspace-write', 'filesystem-write', 'deploy', 'delete',
        ],
      }, { workspaceId: slice3WsId, clientId: slice3ClientId });
      const slice3Key = slice3Mint.json && (slice3Mint.json.token || slice3Mint.json.key);
      ok('explicit_slice3_key_minted',
        slice3Mint.status === 200 && typeof slice3Key === 'string',
        JSON.stringify(slice3Mint.json || {}));

      // Ensure reference manifest is ready for bulk-transform preview/apply
      for (let attempt = 0; attempt < 40; attempt++) {
        const refReady = await req('GET', '/api/agent/reference/status', SESSION_TOKEN);
        if (refReady.json?.manifest?.state === 'ready') break;
        await sleep(50);
      }

      const filesListRes = await req('GET', `/api/agent/files/list?root=workspace&path=${encodeURIComponent(slice3ModId)}`, slice3Key, undefined, slice3Address);
      capabilityResponses.set('files.list', filesListRes);
      ok('curated_files_list_returns_bounded_items_and_root_id',
        filesListRes.status === 200
          && filesListRes.json?.ok === true
          && typeof filesListRes.json?.workspaceRootId === 'string'
          && !JSON.stringify(filesListRes.json).includes(safeWorkspace),
        JSON.stringify({ status: filesListRes.status, count: filesListRes.json?.totalItems }));

      const filesReadRes = await req('GET', `/api/agent/files/read?root=workspace&path=${encodeURIComponent(`${slice3ModId}/md/main.xml`)}`, slice3Key, undefined, slice3Address);
      capabilityResponses.set('files.read', filesReadRes);
      ok('curated_files_read_redacts_absolute_path_and_returns_sha256',
        filesReadRes.status === 200
          && filesReadRes.json?.ok === true
          && filesReadRes.json?.absolutePath === undefined
          && typeof filesReadRes.json?.sha256 === 'string',
        JSON.stringify({ status: filesReadRes.status, bytes: filesReadRes.json?.bytes }));

      const filesWriteStrictRefused = await req('POST', '/api/agent/files/write', slice3Key, {
        path: `${slice3ModId}/md/main.xml`,
        content: '<mdscript><cues><cue name="Broken"></cues></mdscript>',
        expectedSha256: filesReadRes.json?.sha256,
      }, { ...slice3Address, operationId: null });
      ok('curated_files_write_default_strict_refuses_malformed_xml_before_write',
        filesWriteStrictRefused.status === 422
          && filesWriteStrictRefused.json?.code === 'REJECTED_BY_STRICT_VALIDATION'
          && fs.readFileSync(path.join(slice3ModDir, 'md', 'main.xml'), 'utf8') === slice3InitialMd,
        JSON.stringify(filesWriteStrictRefused.json || {}));

      const slice3UpdatedMd = slice3InitialMd.replace("'v1'", "'v2'");
      const filesWriteRes = await req('POST', '/api/agent/files/write', slice3Key, {
        path: `${slice3ModId}/md/main.xml`,
        content: slice3UpdatedMd,
        expectedSha256: filesReadRes.json?.sha256,
        expectedWorkspaceRootId: filesListRes.json?.workspaceRootId,
      }, { ...slice3Address, operationId: null });
      capabilityResponses.set('files.write', filesWriteRes);
      ok('curated_files_write_commits_cas_checked_bytes_without_host_path',
        filesWriteRes.status === 200
          && filesWriteRes.json?.ok === true
          && filesWriteRes.json?.written?.absolutePath === undefined
          && fs.readFileSync(path.join(slice3ModDir, 'md', 'main.xml'), 'utf8') === slice3UpdatedMd,
        JSON.stringify({ status: filesWriteRes.status, written: filesWriteRes.json?.written }));

      const slice3History = await req('GET', '/api/agent/history?kind=edit&limit=10', slice3Key, undefined, slice3Address);
      const slice3EditRow = (slice3History.json?.rows || []).find(r => r.revertible === true);
      const curatedHistoryRevert = await req('POST', '/api/agent/history/revert', slice3Key, {
        id: slice3EditRow?.id || 'missing',
      }, { ...slice3Address, operationId: null });
      capabilityResponses.set('history.revert', curatedHistoryRevert);
      ok('curated_history_revert_restores_edited_file_bytes',
        curatedHistoryRevert.status === 200
          && curatedHistoryRevert.json?.ok === true
          && fs.readFileSync(path.join(slice3ModDir, 'md', 'main.xml'), 'utf8') === slice3InitialMd,
        JSON.stringify(curatedHistoryRevert.json || {}));

      // --- #69 (FF-30) + #19: Reversible single-file removal, undo-create & one-use recovery ---
      const ff30Rel = `${slice3ModId}/md/ff30_candidate.xml`;
      const ff30Abs = path.join(slice3ModDir, 'md', 'ff30_candidate.xml');
      const ff30V1 = '<mdscript name="Ff30Candidate"><cues><cue name="V1"/></cues></mdscript>\n';
      const ff30V2 = '<mdscript name="Ff30Candidate"><cues><cue name="V2"/></cues></mdscript>\r\n';
      const rootId = filesListRes.json?.workspaceRootId;

      const curatedCreate = await req('POST', '/api/agent/files/write', slice3Key, {
        path: ff30Rel,
        content: ff30V1,
        expectedSha256: null,
        expectedWorkspaceRootId: rootId,
      }, { ...slice3Address, operationId: null });
      const curatedUndoCreate = await req('POST', '/api/agent/files/restore', slice3Key, {
        recoveryId: curatedCreate.json?.recovery?.id || 'missing',
        expectedWorkspaceRootId: rootId,
      }, { ...slice3Address, operationId: null });
      const curatedUndoReplay = await req('POST', '/api/agent/files/restore', slice3Key, {
        recoveryId: curatedCreate.json?.recovery?.id || 'missing',
      }, { ...slice3Address, operationId: null });
      ok('curated_files_write_null_sha_emits_one_use_undo_create_recovery',
        curatedCreate.status === 200
          && curatedCreate.json?.recovery?.operation === 'undo-create'
          && curatedUndoCreate.status === 200
          && curatedUndoCreate.json?.action === 'removed-created-file'
          && !fs.existsSync(ff30Abs)
          && curatedUndoReplay.status === 409
          && curatedUndoReplay.json?.code === 'RECOVERY_ALREADY_USED',
        JSON.stringify({ create: curatedCreate.status, undo: curatedUndoCreate.status, replay: curatedUndoReplay.json }));

      // Full create -> edit -> remove -> restore cycle on curated capabilities + cross-workspace & negative guards
      const curatedCreate2 = await req('POST', '/api/agent/files/write', slice3Key, {
        path: ff30Rel,
        content: ff30V1,
        expectedSha256: null,
      }, { ...slice3Address, operationId: null });
      const curatedEdit2 = await req('POST', '/api/agent/files/write', slice3Key, {
        path: ff30Rel,
        content: ff30V2,
        expectedSha256: curatedCreate2.json?.written?.sha256,
      }, { ...slice3Address, operationId: null });
      const staleUndoAfterEdit = await req('POST', '/api/agent/files/restore', slice3Key, {
        recoveryId: curatedCreate2.json?.recovery?.id || 'missing',
      }, { ...slice3Address, operationId: null });
      const badDeleteDir = await req('POST', '/api/agent/files/delete', slice3Key, {
        path: `${slice3ModId}/md`,
        expectedSha256: curatedEdit2.json?.written?.sha256,
      }, { ...slice3Address, operationId: null });
      const badDeleteHash = await req('POST', '/api/agent/files/delete', slice3Key, {
        path: ff30Rel,
        expectedSha256: '0'.repeat(64),
      }, { ...slice3Address, operationId: null });
      const badDeleteTraversal = await req('POST', '/api/agent/files/delete', slice3Key, {
        path: '../ff30_escape.xml',
        expectedSha256: curatedEdit2.json?.written?.sha256,
      }, { ...slice3Address, operationId: null });
      const badDeleteRoot = await req('POST', '/api/agent/files/delete', slice3Key, {
        path: ff30Rel,
        expectedSha256: curatedEdit2.json?.written?.sha256,
        expectedWorkspaceRootId: 'f'.repeat(64),
      }, { ...slice3Address, operationId: null });
      ok('curated_files_delete_and_undo_create_refuse_stale_hash_directory_traversal_and_wrong_root',
        staleUndoAfterEdit.status === 409 && staleUndoAfterEdit.json?.code === 'RECOVERY_STALE'
          && badDeleteDir.status === 400 && badDeleteDir.json?.code === 'NOT_A_REGULAR_FILE'
          && badDeleteHash.status === 409 && badDeleteHash.json?.code === 'FILE_CHANGED'
          && badDeleteTraversal.status === 403 && badDeleteTraversal.json?.code === 'PATH_TRAVERSAL_FORBIDDEN'
          && badDeleteRoot.status === 409 && badDeleteRoot.json?.code === 'WORKSPACE_ROOT_CHANGED'
          && fs.readFileSync(ff30Abs, 'utf8') === ff30V2,
        JSON.stringify({
          stale: staleUndoAfterEdit.status,
          dir: badDeleteDir.status,
          hash: badDeleteHash.status,
          traversal: badDeleteTraversal.status,
          root: badDeleteRoot.status,
        }));

      const filesDeleteRes = await req('POST', '/api/agent/files/delete', slice3Key, {
        path: ff30Rel,
        expectedSha256: curatedEdit2.json?.written?.sha256,
        expectedWorkspaceRootId: rootId,
      }, { ...slice3Address, operationId: null });
      capabilityResponses.set('files.delete', filesDeleteRes);

      // Wrong workspace on restore must fail closed with 403 RECOVERY_WORKSPACE_MISMATCH without consuming recovery
      const otherClientId = 'client_route_slice3_other';
      const otherWsCreate = await req('POST', '/api/agent/workspaces', SESSION_TOKEN, {
        clientId: otherClientId,
        name: 'other_ff30_ws',
      }, { clientId: otherClientId, operationId: 'create-other-ff30-ws' });
      const wrongWsRestore = await req('POST', '/api/fs/restore-file', SESSION_TOKEN, {
        recoveryId: filesDeleteRes.json?.recovery?.id || 'missing',
      }, { workspaceId: otherWsCreate.json?.workspaceId, clientId: otherClientId, operationId: null });

      const filesRestoreRes = await req('POST', '/api/agent/files/restore', slice3Key, {
        recoveryId: filesDeleteRes.json?.recovery?.id || 'missing',
        expectedWorkspaceRootId: rootId,
      }, { ...slice3Address, operationId: null });
      capabilityResponses.set('files.restore', filesRestoreRes);
      const filesRestoreReplay = await req('POST', '/api/agent/files/restore', slice3Key, {
        recoveryId: filesDeleteRes.json?.recovery?.id || 'missing',
      }, { ...slice3Address, operationId: null });
      ok('curated_files_delete_and_restore_preserve_exact_bytes_workspace_isolation_and_one_use_cas',
        filesDeleteRes.status === 200
          && filesDeleteRes.json?.ok === true
          && !JSON.stringify(filesDeleteRes.json).includes(safeWorkspace)
          && wrongWsRestore.status === 403 && wrongWsRestore.json?.code === 'RECOVERY_WORKSPACE_MISMATCH'
          && filesRestoreRes.status === 200
          && filesRestoreRes.json?.action === 'restored'
          && fs.readFileSync(ff30Abs, 'utf8') === ff30V2
          && filesRestoreReplay.status === 409 && filesRestoreReplay.json?.code === 'RECOVERY_ALREADY_USED',
        JSON.stringify({
          del: filesDeleteRes.status,
          wrongWs: wrongWsRestore.status,
          restore: filesRestoreRes.status,
          replay: filesRestoreReplay.status,
        }));

      // #19 P4 Slice 9: files.inventory.read@1, files.scaffold@1 (undo-create-dir), and files.delete.dir@1 (delete-dir)
      const invRes = await req('GET', '/api/agent/files/inventory', slice3Key, undefined, { ...slice3Address, operationId: null });
      capabilityResponses.set('files.inventory.read', invRes);
      const scaffoldPreviewRes = await req('POST', '/api/agent/files/scaffold', slice3Key, {
        id: 'route_scaffolded_mod',
        name: 'Route Scaffolded Mod',
        starterKind: 'md_cue',
        apply: false,
      }, { ...slice3Address, operationId: null });
      const absentAfterScaffoldPreview = !fs.existsSync(path.join(safeWorkspace, 'route_scaffolded_mod'));
      const scaffoldApplyRes = await req('POST', '/api/agent/files/scaffold', slice3Key, {
        id: 'route_scaffolded_mod',
        name: 'Route Scaffolded Mod',
        starterKind: 'md_cue',
        apply: true,
        expectedWorkspaceRootId: rootId,
      }, { ...slice3Address, operationId: null });
      capabilityResponses.set('files.scaffold', scaffoldApplyRes);
      const existedAfterScaffold = fs.existsSync(path.join(safeWorkspace, 'route_scaffolded_mod', 'md', 'route_scaffolded_mod.xml'));
      const scaffoldDupRes = await req('POST', '/api/agent/files/scaffold', slice3Key, {
        id: 'route_scaffolded_mod',
        apply: true,
      }, { ...slice3Address, operationId: null });
      const dirPreviewRes = await req('POST', '/api/agent/files/delete-dir', slice3Key, {
        path: 'route_scaffolded_mod/md',
        apply: false,
      }, { ...slice3Address, operationId: null });
      const dirStaleRes = await req('POST', '/api/agent/files/delete-dir', slice3Key, {
        path: 'route_scaffolded_mod/md',
        apply: true,
        expectedTreeSha256: '0'.repeat(64),
      }, { ...slice3Address, operationId: null });
      const dirDeleteRes = await req('POST', '/api/agent/files/delete-dir', slice3Key, {
        path: 'route_scaffolded_mod/md',
        apply: true,
        expectedTreeSha256: dirPreviewRes.json?.treeSha256,
        expectedWorkspaceRootId: rootId,
      }, { ...slice3Address, operationId: null });
      capabilityResponses.set('files.delete.dir', dirDeleteRes);
      const absentAfterDirDelete = !fs.existsSync(path.join(safeWorkspace, 'route_scaffolded_mod', 'md'));
      const dirRestoreRes = await req('POST', '/api/agent/files/restore', slice3Key, {
        recoveryId: dirDeleteRes.json?.recovery?.id || 'missing',
        expectedWorkspaceRootId: rootId,
      }, { ...slice3Address, operationId: null });
      const existedAfterDirRestore = fs.existsSync(path.join(safeWorkspace, 'route_scaffolded_mod', 'md', 'route_scaffolded_mod.xml'));
      const scaffoldUndoRes = await req('POST', '/api/agent/files/restore', slice3Key, {
        recoveryId: scaffoldApplyRes.json?.recovery?.id || 'missing',
        expectedWorkspaceRootId: rootId,
      }, { ...slice3Address, operationId: null });
      const absentAfterScaffoldUndo = !fs.existsSync(path.join(safeWorkspace, 'route_scaffolded_mod'));
      ok('curated_files_inventory_scaffold_and_delete_dir_enforce_cas_host_redaction_and_reversible_recovery',
        invRes.status === 200
          && invRes.json?.ok === true
          && !JSON.stringify(invRes.json).includes(safeWorkspace)
          && scaffoldPreviewRes.status === 200
          && scaffoldPreviewRes.json?.applied === false
          && absentAfterScaffoldPreview
          && scaffoldApplyRes.status === 201
          && scaffoldApplyRes.json?.applied === true
          && scaffoldApplyRes.json?.recovery?.operation === 'undo-create-dir'
          && !JSON.stringify(scaffoldApplyRes.json).includes(safeWorkspace)
          && existedAfterScaffold
          && scaffoldDupRes.status === 409 && scaffoldDupRes.json?.code === 'MOD_FOLDER_ALREADY_EXISTS'
          && dirPreviewRes.status === 200 && dirPreviewRes.json?.applied === false
          && dirStaleRes.status === 409 && dirStaleRes.json?.code === 'DIRECTORY_CHANGED'
          && dirDeleteRes.status === 200 && dirDeleteRes.json?.recovery?.operation === 'delete-dir'
          && !JSON.stringify(dirDeleteRes.json).includes(safeWorkspace)
          && absentAfterDirDelete
          && dirRestoreRes.status === 200 && dirRestoreRes.json?.action === 'restored-directory'
          && existedAfterDirRestore
          && scaffoldUndoRes.status === 200 && scaffoldUndoRes.json?.action === 'removed-created-directory'
          && absentAfterScaffoldUndo,
        JSON.stringify({
          inv: invRes.status,
          scafPrev: scaffoldPreviewRes.status,
          scafApply: scaffoldApplyRes.status,
          scafDup: scaffoldDupRes.status,
          dirPrev: dirPreviewRes.status,
          dirStale: dirStaleRes.status,
          dirDel: dirDeleteRes.status,
          dirRest: dirRestoreRes.status,
          scafUndo: scaffoldUndoRes.status,
          absentAfterScaffoldPreview,
          existedAfterScaffold,
          absentAfterDirDelete,
          existedAfterDirRestore,
          absentAfterScaffoldUndo,
        }));

      // Legacy deploy-preset parity (#69): existing /api/fs/write client can remove & restore via /api/fs/delete-file + /api/fs/restore-file
      const slice3PresetDeployMint = await req('POST', '/api/agent/keys', SESSION_TOKEN, {
        label: 'route-int-slice3-preset-deploy',
        scope: 'deploy',
        ttl: '1h',
      }, { workspaceId: slice3WsId, clientId: slice3ClientId });
      const slice3PresetDeployKey = slice3PresetDeployMint.json && (slice3PresetDeployMint.json.token || slice3PresetDeployMint.json.key);
      const crossWsDeployDelete = await req('POST', '/api/fs/delete-file', deployKey, {
        path: ff30Rel,
        expectedSha256: curatedEdit2.json?.written?.sha256,
      }, { ...slice3Address, operationId: null });
      const legacyDelete = await req('POST', '/api/fs/delete-file', slice3PresetDeployKey, {
        path: ff30Rel,
        expectedSha256: curatedEdit2.json?.written?.sha256,
        expectedWorkspaceRootId: rootId,
      }, { ...slice3Address, operationId: null });
      const legacyRestore = await req('POST', '/api/fs/restore-file', slice3PresetDeployKey, {
        recoveryId: legacyDelete.json?.recovery?.id || 'missing',
        expectedWorkspaceRootId: rootId,
      }, { ...slice3Address, operationId: null });
      // Clean up temporary ff30_candidate.xml so subsequent modImportPreview file counts stay deterministic
      const cleanupDelete = await req('POST', '/api/fs/delete-file', slice3PresetDeployKey, {
        path: ff30Rel,
        expectedSha256: curatedEdit2.json?.written?.sha256,
      }, { ...slice3Address, operationId: null });
      ok('legacy_deploy_key_supports_reversible_single_file_delete_and_restore_without_broader_access',
        crossWsDeployDelete.status === 403
          && legacyDelete.status === 200
          && legacyRestore.status === 200
          && cleanupDelete.status === 200
          && !fs.existsSync(ff30Abs),
        JSON.stringify({ crossWs: crossWsDeployDelete.status, del: legacyDelete.status, restore: legacyRestore.status, cleanup: cleanupDelete.status }));

      const modDriftRes = await req('GET', `/api/agent/mod-folder/drift?mod=${encodeURIComponent(slice3ModId)}`, slice3Key, undefined, slice3Address);
      capabilityResponses.set('workspace.mod.drift', modDriftRes);
      ok('curated_mod_drift_returns_structured_availability_envelope',
        modDriftRes.status === 200
          && modDriftRes.json?.ok === true
          && typeof modDriftRes.json?.available === 'boolean'
          && modDriftRes.json?.mod === slice3ModId,
        JSON.stringify(modDriftRes.json || {}));

      const modImportPreview = await req('POST', '/api/agent/mod-folder/sync', slice3Key, {
        path: slice3ModId,
        root: 'workspace',
      }, { ...slice3Address, operationId: null });
      const importOpId = `op_route_slice3_import_${crypto.randomBytes(6).toString('hex')}`;
      const modImportHeaderMismatch = await req('POST', '/api/agent/mod-folder/sync', slice3Key, {
        path: slice3ModId,
        root: 'workspace',
        apply: true,
        operationId: importOpId,
        expectedHead: modImportPreview.json?.currentWorkspaceHash,
        expectedSnapshotHash: modImportPreview.json?.currentSnapshotHash,
      }, slice3Address); // auto-injected random x-forge-operation-id header disagrees with body.operationId
      const modImportApply = await req('POST', '/api/agent/mod-folder/sync', slice3Key, {
        path: slice3ModId,
        root: 'workspace',
        apply: true,
        operationId: importOpId,
        expectedHead: modImportPreview.json?.currentWorkspaceHash,
        expectedSnapshotHash: modImportPreview.json?.currentSnapshotHash,
      }, { ...slice3Address, operationId: null });
      capabilityResponses.set('workspace.mod.import', modImportApply);
      ok('curated_mod_import_commits_compact_workspace_with_receipt_and_rejects_header_mismatch',
        modImportPreview.status === 200 && modImportPreview.json?.applied === false
          && modImportHeaderMismatch.status === 400 && modImportHeaderMismatch.json?.code === 'CAPABILITY_INPUT_INVALID'
          && modImportApply.status === 200
          && modImportApply.json?.ok === true
          && modImportApply.json?.applied === true
          && modImportApply.json?.workspace === undefined
          && modImportApply.json?.receipt?.status === 'committed',
        JSON.stringify({ preview: modImportPreview.status, mismatch: modImportHeaderMismatch.status, apply: modImportApply.status, body: modImportApply.json }));

      const bulkRule = {
        pathPrefix: 'assets/units/size_s/macros',
        selector: '/macros/macro/properties/hull/@max',
        operation: 'multiply',
        operand: 1.5,
        rounding: 'nearest',
        roundingIncrement: 100,
        maxFiles: 25,
      };
      const bulkPreview = await req('POST', '/api/agent/bulk-transform/preview-plan', slice3Key, {
        rule: bulkRule,
      }, { ...slice3Address, operationId: null });
      capabilityResponses.set('bulk.transform.preview', bulkPreview);
      const bulkOpId = `op_route_slice3_bulk_${crypto.randomBytes(6).toString('hex')}`;
      const bulkApply = await req('POST', '/api/agent/bulk-transform/execute', slice3Key, {
        operationId: bulkOpId,
        rule: bulkRule,
        expectedPlanHash: bulkPreview.json?.planHash,
        expectedHead: bulkPreview.json?.workspaceHash,
        expectedSnapshotHash: bulkPreview.json?.snapshotHash,
      }, { ...slice3Address, operationId: null });
      capabilityResponses.set('bulk.transform.apply', bulkApply);
      ok('curated_bulk_transform_preview_and_execute_commit_compact_receipt',
        bulkPreview.status === 200
          && bulkPreview.json?.ok === true
          && bulkPreview.json?.matchedFiles === 1
          && bulkApply.status === 200
          && bulkApply.json?.success === true
          && bulkApply.json?.applied === true
          && bulkApply.json?.added === 1
          && bulkApply.json?.workspace === undefined
          && bulkApply.json?.receipt?.status === 'committed',
        JSON.stringify({ preview: bulkPreview.status, apply: bulkApply.status, body: bulkApply.json }));
    } finally {
      fs.rmSync(slice3ModDir, { recursive: true, force: true });
    }
  }

  // --- #19 P4 SLICE 4: AUTHORING & ECOSYSTEM READ/ANALYZE CAPABILITIES ---
  {
    const exprSuggestRes = await req('POST', '/api/agent/suggest/expression', readKey, {
      text: '$st.',
      caret: 4,
      variableTypes: { $st: 'station' },
      limit: 25,
    }, { operationId: null });
    capabilityResponses.set('expression.suggest', exprSuggestRes);
    const exprSuggestBad = await req('POST', '/api/agent/suggest/expression', readKey, {
      text: '$st.',
      unexpected: true,
    }, { operationId: null });
    ok('agent_expression_suggest_supports_variable_types_and_rejects_unknown_fields',
      exprSuggestRes.status === 200
        && typeof exprSuggestRes.json?.available === 'boolean'
        && typeof exprSuggestRes.json?.total === 'number'
        && typeof exprSuggestRes.json?.truncated === 'boolean'
        && Array.isArray(exprSuggestRes.json?.suggestions)
        && exprSuggestBad.status === 400 && exprSuggestBad.json?.code === 'CAPABILITY_INPUT_INVALID',
      JSON.stringify({ status: exprSuggestRes.status, bad: exprSuggestBad.status, body: exprSuggestRes.json }));

    const depGraphAnon = await req('GET', '/api/agent/extensions/dependency-graph', null);
    const depGraphRes = await req('GET', '/api/agent/extensions/dependency-graph', readKey);
    capabilityResponses.set('extensions.dependencies.analyze', depGraphRes);
    const depGraphBad = await req('GET', '/api/agent/extensions/dependency-graph?unexpected=1', readKey);
    ok('agent_extensions_dependency_graph_requires_auth_and_redacts_extensions_root',
      depGraphAnon.status === 401
        && depGraphRes.status === 200
        && depGraphRes.json?.success === true
        && depGraphRes.json?.extensionsRoot === undefined
        && Array.isArray(depGraphRes.json?.nodes)
        && Array.isArray(depGraphRes.json?.loadOrder)
        && depGraphBad.status === 400 && depGraphBad.json?.code === 'CAPABILITY_INPUT_INVALID',
      JSON.stringify({ anon: depGraphAnon.status, status: depGraphRes.status, bad: depGraphBad.status }));

    const overrideMapRes = await req('GET', '/api/agent/override-map?file=libraries%2Ffactions.xml', readKey);
    capabilityResponses.set('extensions.overrides.analyze', overrideMapRes);
    const overrideMapBad = await req('GET', '/api/agent/override-map?file=..%2Fsecret.xml', readKey);
    ok('agent_override_map_returns_target_resolution_and_rejects_traversal',
      overrideMapRes.status === 200
        && overrideMapRes.json?.success === true
        && overrideMapRes.json?.targetFile === 'libraries/factions.xml'
        && Array.isArray(overrideMapRes.json?.entries)
        && overrideMapBad.status === 400 && overrideMapBad.json?.code === 'CAPABILITY_INPUT_INVALID',
      JSON.stringify({ status: overrideMapRes.status, bad: overrideMapBad.status }));

    const patchTargetsRes = await req('GET', '/api/agent/patch-targets?q=factions&limit=10', readKey);
    capabilityResponses.set('patch.targets.list', patchTargetsRes);
    const patchTargetsBad = await req('GET', '/api/agent/patch-targets?limit=101', readKey);
    ok('agent_patch_targets_lists_paths_and_enforces_limit_bounds',
      patchTargetsRes.status === 200
        && patchTargetsRes.json?.success === true
        && Array.isArray(patchTargetsRes.json?.items)
        && patchTargetsBad.status === 400 && patchTargetsBad.json?.code === 'CAPABILITY_INPUT_INVALID',
      JSON.stringify({ status: patchTargetsRes.status, bad: patchTargetsBad.status }));

    const xpathSynthRes = await req('POST', '/api/agent/xpath-synth', readKey, {
      vanillaXml: '<wares><ware id="test_ware" price="100"/></wares>',
      editedXml: '<wares><ware id="test_ware" price="150"/></wares>',
      targetFile: 'libraries/wares.xml',
      sourceSignature: null,
    }, { operationId: null });
    capabilityResponses.set('patch.xpath.synthesize', xpathSynthRes);
    const xpathSynthBad = await req('POST', '/api/agent/xpath-synth', readKey, {
      editedXml: '<wares/>',
      unexpected: true,
    }, { operationId: null });
    ok('agent_xpath_synth_synthesizes_diff_and_accepts_null_signature',
      xpathSynthRes.status === 200
        && xpathSynthRes.json?.success === true
        && typeof xpathSynthRes.json?.diffXml === 'string'
        && xpathSynthRes.json.diffXml.includes('150')
        && Array.isArray(xpathSynthRes.json?.ops)
        && xpathSynthBad.status === 400 && xpathSynthBad.json?.code === 'CAPABILITY_INPUT_INVALID',
      JSON.stringify({ status: xpathSynthRes.status, bad: xpathSynthBad.status, body: xpathSynthRes.json }));

    // Seed minimal universe cat/dat if absent so galaxy-map returns 200 for capability output contract check.
    let seededGalaxyCat = false;
    const catPath = path.join(gameRoot, '01.cat');
    const datPath = path.join(gameRoot, '01.dat');
    if (!fs.existsSync(catPath) && !fs.existsSync(path.join(gameRoot, 'maps', 'xu_ep2_universe', 'galaxy.xml'))) {
      const galXml = Buffer.from('<macros><macro name=" Xu_Ep2_universe_macro " class="galaxy"><connections><connection name="Cluster_01_connection" ref="clusters"><offset><position x="100" y="0" z="200"/></offset><macro ref="Cluster_01_macro" connection="galaxy"/></connection></connections></macro></macros>', 'utf8');
      const cluXml = Buffer.from('<macros><macro name="Cluster_01_macro" class="cluster"><connections><connection name="Cluster_01_Sector001_connection" ref="sectors"><offset><position x="10" y="0" z="20"/></offset><macro ref="Cluster_01_Sector001_macro" connection="cluster"/></connection></connections></macro></macros>', 'utf8');
      const datBuf = Buffer.concat([galXml, cluXml]);
      const catText = `maps/xu_ep2_universe/galaxy.xml ${galXml.length} 1700000000 00000000000000000000000000000000\nmaps/xu_ep2_universe/clusters.xml ${cluXml.length} 1700000000 00000000000000000000000000000000\n`;
      fs.writeFileSync(datPath, datBuf);
      fs.writeFileSync(catPath, catText, 'utf8');
      seededGalaxyCat = true;
    }
    try {
      const galaxyMapRes = await req('GET', '/api/agent/galaxy-map?q=Cluster_01', readKey);
      capabilityResponses.set('reference.galaxy.read', galaxyMapRes);
      const galaxyMapBad = await req('GET', '/api/agent/galaxy-map?unexpected=1', readKey);
      ok('agent_galaxy_map_returns_filtered_universe_and_rejects_unknown_query',
        galaxyMapRes.status === 200
          && galaxyMapRes.json?.success === true
          && galaxyMapRes.json?.counts?.clusters >= 1
          && Array.isArray(galaxyMapRes.json?.clusters)
          && Array.isArray(galaxyMapRes.json?.sectors)
          && galaxyMapBad.status === 400 && galaxyMapBad.json?.code === 'CAPABILITY_INPUT_INVALID',
        JSON.stringify({ status: galaxyMapRes.status, bad: galaxyMapBad.status, body: galaxyMapRes.json }));
    } finally {
      if (seededGalaxyCat) {
        fs.rmSync(catPath, { force: true });
        fs.rmSync(datPath, { force: true });
      }
    }
  }

  // --- #19 P4 SLICE 5: ROUND-TRIP, QUICK-FIXES, WARNING SUPPRESSION, REVIEW REVOKE & NEXUS BUILD/VERIFY ---
  {
    const slice5ModId = 'route_slice5_mod';
    const slice5ModDir = path.join(safeWorkspace, slice5ModId);
    fs.mkdirSync(path.join(slice5ModDir, 'md'), { recursive: true });
    fs.mkdirSync(path.join(slice5ModDir, 'aiscripts'), { recursive: true });
    fs.writeFileSync(
      path.join(slice5ModDir, 'content.xml'),
      `<?xml version="1.0" encoding="utf-8"?>\n<content id="${slice5ModId}" name="Route Slice 5 Mod" version="100" author="ForgeQA" date="2026-11-24" save="0" description="Slice 5 route integration mod"><text language="44" name="Route Slice 5 Mod" description="Slice 5 route integration mod" author="ForgeQA"/></content>\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(slice5ModDir, 'md', 'main.xml'),
      '<?xml version="1.0" encoding="utf-8"?>\n<mdscript name="RouteSlice5Main"><cues><cue name="Boot"><conditions><event_game_loaded/></conditions><actions><debug_text text="\'ok\'"/></actions></cue></cues></mdscript>\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(slice5ModDir, 'aiscripts', 'legacy.xml'),
      '<?xml version="1.0" encoding="utf-8"?>\n<aiscript name="RouteSlice5Legacy"><attention min="unknown"><actions><do_if value="$ship.isexceedingmadscore"><debug_text text="\'warn\'"/></do_if></actions></attention></aiscript>\n',
      'utf8',
    );
    const slice5Scope = {
      code: 'migration.deprecated_property',
      file: 'aiscripts/legacy.xml',
      sourceRef: '9.00:isexceedingmadscore',
    };
    const slice5Client = 'client_route_slice5';
    try {
      const slice5WsRes = await req('POST', '/api/agent/workspaces', SESSION_TOKEN, {
        clientId: slice5Client,
        name: slice5ModId,
      }, { clientId: slice5Client });
      const slice5WsId = slice5WsRes.json?.workspaceId;
      const slice5Addr = { workspaceId: slice5WsId };

      const slice5Imp = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, {
        path: slice5ModId,
        root: 'workspace',
      }, { clientId: slice5Client, workspaceId: slice5WsId });
      await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
        workspace: slice5Imp.json?.workspace,
        force: true,
      }, { clientId: slice5Client, workspaceId: slice5WsId });

      const slice5ReadMint = await req('POST', '/api/agent/keys', SESSION_TOKEN, {
        label: 'route-slice5-preset-read',
        scope: 'read',
        ttl: '1h',
      }, { workspaceId: slice5WsId, clientId: slice5Client });
      const slice5ReadKey = slice5ReadMint.json && (slice5ReadMint.json.token || slice5ReadMint.json.key);

      const slice5ExplicitMint = await req('POST', '/api/agent/keys', SESSION_TOKEN, {
        label: 'route-slice5-explicit-deploy',
        scope: 'deploy',
        ttl: '1h',
        authorityMode: 'exact',
        capabilityIdentities: [
          'release.artifact.verify@1',
          'release.nexus.prepare@1',
          'reviews.warning.revoke@1',
          'rules.suppression.apply@1',
          'rules.suppression.prepare@1',
        ],
        allowedEffects: [
          'read', 'analyze', 'filesystem-write', 'package', 'delete', 'audit-write', 'audit-retention-delete',
        ],
      }, { workspaceId: slice5WsId, clientId: slice5Client });
      const slice5ExplicitKey = slice5ExplicitMint.json && (slice5ExplicitMint.json.token || slice5ExplicitMint.json.key);

      const roundTripRes = await req('POST', '/api/agent/mod-folder/round-trip', slice5ReadKey, {
        path: slice5ModId,
        root: 'workspace',
      }, { ...slice5Addr, operationId: null });
      capabilityResponses.set('workspace.roundtrip.check', roundTripRes);
      const roundTripBad = await req('POST', '/api/agent/mod-folder/round-trip', slice5ReadKey, {
        path: slice5ModId,
        extra: true,
      }, { ...slice5Addr, operationId: null });
      ok('curated_round_trip_check_redacts_host_folder_and_rejects_unknown_fields',
        roundTripRes.status === 200
          && roundTripRes.json?.ok === true
          && roundTripRes.json?.lossless === true
          && roundTripRes.json?.importReport?.folder === undefined
          && !JSON.stringify(roundTripRes.json).includes(safeWorkspace)
          && roundTripBad.status === 400 && roundTripBad.json?.code === 'CAPABILITY_INPUT_INVALID',
        JSON.stringify({ status: roundTripRes.status, bad: roundTripBad.status }));

      const quickFixesRes = await req('POST', '/api/agent/quick-fixes', slice5ReadKey, {
        limit: 25,
      }, { ...slice5Addr, operationId: null });
      capabilityResponses.set('diagnostics.quick.fixes', quickFixesRes);
      const quickFixesBad = await req('POST', '/api/agent/quick-fixes', slice5ReadKey, {
        limit: 201,
      }, { ...slice5Addr, operationId: null });
      ok('curated_quick_fixes_resolves_addressed_workspace_and_enforces_limit',
        quickFixesRes.status === 200
          && quickFixesRes.json?.ok === true
          && Array.isArray(quickFixesRes.json?.fixes)
          && quickFixesBad.status === 400 && quickFixesBad.json?.code === 'CAPABILITY_INPUT_INVALID',
        JSON.stringify({ status: quickFixesRes.status, bad: quickFixesBad.status }));

      const suppPrepRes = await req('POST', '/api/agent/project-rules/suppression/prepare', slice5ReadKey, {
        useAddressedWorkspace: true,
        scope: slice5Scope,
      }, { ...slice5Addr, operationId: null });
      capabilityResponses.set('rules.suppression.prepare', suppPrepRes);
      const presetDeniedSuppress = await req('POST', '/api/agent/project-rules/suppression/apply', deployKey, {
        path: slice5ModId,
        scope: slice5Scope,
        expectedSha256: null,
        review: { ...(suppPrepRes.json?.defaults || {}), owner: 'ForgeQA' },
      }, { operationId: null });
      const suppApplyRes = await req('POST', '/api/agent/project-rules/suppression/apply', slice5ExplicitKey, {
        useAddressedWorkspace: true,
        scope: slice5Scope,
        expectedSha256: suppPrepRes.json?.expectedSha256 ?? null,
        review: { ...(suppPrepRes.json?.defaults || {}), owner: 'ForgeQA' },
      }, { ...slice5Addr, operationId: null });
      capabilityResponses.set('rules.suppression.apply', suppApplyRes);
      ok('curated_suppression_prepare_and_apply_require_explicit_grant_and_write_rules',
        suppPrepRes.status === 200
          && suppPrepRes.json?.ok === true
          && presetDeniedSuppress.status === 403 && presetDeniedSuppress.json?.authorityCode === 'CAPABILITY_NOT_GRANTED'
          && suppApplyRes.status === 200
          && suppApplyRes.json?.ok === true
          && suppApplyRes.json?.status === 'VERIFIED'
          && fs.existsSync(path.join(slice5ModDir, 'forge.rules.json')),
        JSON.stringify({ prep: suppPrepRes.status, denied: presetDeniedSuppress.status, apply: suppApplyRes.status, body: suppApplyRes.json }));

      // Remove forge.rules.json so warning remains active for warning-review acceptance + revocation
      fs.rmSync(path.join(slice5ModDir, 'forge.rules.json'), { force: true });
      const slice5Reimp = await req('POST', '/api/agent/mod-folder/import', SESSION_TOKEN, {
        path: slice5ModId,
        root: 'workspace',
      }, { clientId: slice5Client, workspaceId: slice5WsId });
      await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
        workspace: slice5Reimp.json?.workspace,
        force: true,
      }, { clientId: slice5Client, workspaceId: slice5WsId });

      const nexusBuildRes = await req('POST', '/api/agent/release/nexus/build', slice5ExplicitKey, {
        useAddressedWorkspace: true,
        bump: 'patch',
      }, { ...slice5Addr, operationId: null });
      capabilityResponses.set('release.nexus.prepare', nexusBuildRes);
      const artifactVerifyRes = await req('GET', `/api/agent/release/artifact/status?platform=nexus&modId=${encodeURIComponent(slice5ModId)}&artifactFile=${encodeURIComponent(nexusBuildRes.json?.artifactFile || 'missing.zip')}`, slice5ReadKey, undefined, slice5Addr);
      capabilityResponses.set('release.artifact.verify', artifactVerifyRes);
      const artifactVerifyBad = await req('GET', `/api/agent/release/artifact/status?platform=nexus&modId=${encodeURIComponent(slice5ModId)}&artifactFile=..%2Fescape.zip`, slice5ReadKey, undefined, slice5Addr);
      ok('curated_nexus_release_build_and_artifact_status_redact_host_paths_and_verify_zip',
        nexusBuildRes.status === 200
          && nexusBuildRes.json?.ok === true
          && nexusBuildRes.json?.status === 'VERIFIED'
          && !JSON.stringify(nexusBuildRes.json).includes(safeWorkspace)
          && artifactVerifyRes.status === 200
          && artifactVerifyRes.json?.verified === true
          && artifactVerifyRes.json?.sha256 === nexusBuildRes.json?.sha256
          && artifactVerifyBad.status === 400 && artifactVerifyBad.json?.code === 'CAPABILITY_INPUT_INVALID',
        JSON.stringify({ build: nexusBuildRes.status, verify: artifactVerifyRes.status, bad: artifactVerifyBad.status, buildBody: nexusBuildRes.json }));

      // Warning review acceptance + curated revocation
      const s5Dry1 = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, {
        path: slice5ModId,
        root: 'workspace',
        dryRun: true,
      }, { clientId: slice5Client, workspaceId: slice5WsId });
      const s5Warning = (s5Dry1.json?.validation?.evidence?.findings || []).find(f => f.severity === 'warning');
      const s5Acceptances = s5Warning
        ? [{ findingId: s5Warning.findingId, bindingHash: s5Dry1.json?.bindingHash, reason: 'Reviewed warning for slice5 revoke check.' }]
        : [];
      const s5Dry2 = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, {
        path: slice5ModId,
        root: 'workspace',
        dryRun: true,
        acceptances: s5Acceptances,
      }, { clientId: slice5Client, workspaceId: slice5WsId });
      const s5Deploy = await req('POST', '/api/agent/deploy-verify', SESSION_TOKEN, {
        path: slice5ModId,
        root: 'workspace',
        dryRun: false,
        acceptances: s5Acceptances,
        expectedModId: s5Dry2.json?.modId,
        expectedSourceHash: s5Dry2.json?.sourceHash,
        expectedArtifactHash: s5Dry2.json?.artifactHash,
        expectedBindingHash: s5Dry2.json?.bindingHash,
        expectedTargetFingerprint: s5Dry2.json?.targetFingerprint,
      }, { clientId: slice5Client, workspaceId: slice5WsId });
      const s5AccId = s5Deploy.json?.acceptanceRecords?.[0]?.id || 'ar_' + '0'.repeat(64);
      const s5ScopeHash = s5Dry2.json?.validation?.review?.warningReviews?.scopeHash || '0'.repeat(64);
      const revokeReviewRes = await req('POST', '/api/agent/warning-reviews/revoke-review', slice5ExplicitKey, {
        receiptId: s5AccId,
        reviewScopeHash: s5ScopeHash,
        reason: 'Revoke slice5 warning acceptance via curated capability',
      }, { ...slice5Addr, operationId: null });
      capabilityResponses.set('reviews.warning.revoke', revokeReviewRes);
      const revokeReviewBad = await req('POST', '/api/agent/warning-reviews/revoke-review', slice5ExplicitKey, {
        receiptId: s5AccId,
        reviewScopeHash: s5ScopeHash,
        reason: 'bad',
        unexpected: true,
      }, { ...slice5Addr, operationId: null });
      ok('curated_warning_review_revoke_records_immutable_revocation_and_rejects_unknown_fields',
        s5Deploy.status === 200
          && revokeReviewRes.status === 200
          && revokeReviewRes.json?.ok === true
          && revokeReviewRes.json?.outcome === 'warning-review-revoked'
          && revokeReviewBad.status === 400 && revokeReviewBad.json?.code === 'CAPABILITY_INPUT_INVALID',
        JSON.stringify({ deploy: s5Deploy.status, revoke: revokeReviewRes.status, bad: revokeReviewBad.status, body: revokeReviewRes.json }));
    } finally {
      fs.rmSync(slice5ModDir, { recursive: true, force: true });
      fs.rmSync(path.join(gameRoot, 'extensions', slice5ModId), { recursive: true, force: true });
    }
  }

  // --- #130 / #19 P4 SLICE 6: MULTI-SOURCE WORKSPACE SYMBOLS & CAS MD SYMBOL RENAME ---
  {
    const slice6ModId = 'slice6_symbols_rename_mod';
    const slice6ModDir = path.join(safeWorkspace, slice6ModId);
    fs.mkdirSync(path.join(slice6ModDir, 'md'), { recursive: true });
    fs.writeFileSync(
      path.join(slice6ModDir, 'content.xml'),
      `<?xml version="1.0" encoding="utf-8"?>\n<content id="${slice6ModId}" name="Slice 6 Mod" version="100" author="ForgeQA" date="2026-11-24" save="0"/>\n`,
      'utf8',
    );
    const s6One = '<mdscript name="Slice6One"><cues><cue name="TargetCue"><conditions><event_cue_signalled/></conditions><actions><signal_cue cue="TargetCue"/></actions></cue></cues></mdscript>\n';
    const s6Two = '<mdscript name="Slice6Two"><cues><cue name="CallerCue"><conditions><event_cue_signalled/></conditions><actions><signal_cue cue="md.Slice6One.TargetCue"/></actions></cue></cues></mdscript>\n';
    fs.writeFileSync(path.join(slice6ModDir, 'md', 'one.xml'), s6One, 'utf8');
    fs.writeFileSync(path.join(slice6ModDir, 'md', 'two.xml'), s6Two, 'utf8');
    try {
      const symRes = await req(
        'GET',
        `/api/agent/mod-folder/symbols?${new URLSearchParams({ q: 'TargetCue', path: slice6ModId })}`,
        readKey,
        undefined,
        { workspaceId: WORKSPACE_ID, operationId: null },
      );
      capabilityResponses.set('project.symbols.search', symRes);
      const symBad = await req(
        'GET',
        '/api/agent/mod-folder/symbols?q=TargetCue&unexpected=1',
        readKey,
        undefined,
        { workspaceId: WORKSPACE_ID, operationId: null },
      );
      ok('workspace_symbols_route_searches_mod_without_host_path_disclosure_and_rejects_unknown_query',
        symRes.status === 200
          && symRes.json?.ok === true
          && symRes.json?.symbols?.[0]?.qualifiedName === 'md.Slice6One.TargetCue'
          && !JSON.stringify(symRes.json).includes(safeWorkspace)
          && symBad.status === 400 && symBad.json?.code === 'CAPABILITY_INPUT_INVALID',
        JSON.stringify({ status: symRes.status, bad: symBad.status, body: symRes.json }));

      const renameMint = await req('POST', '/api/agent/keys', SESSION_TOKEN, {
        label: 'slice6-md-rename-explicit',
        scope: 'write',
        ttl: '1h',
        authorityMode: 'exact',
        capabilityIdentities: ['project.md.rename@1'],
        allowedEffects: ['filesystem-write', 'audit-write', 'audit-retention-delete'],
      }, { workspaceId: WORKSPACE_ID });
      const renameKey = renameMint.json?.token || renameMint.json?.key;

      // Preset deploy key without explicit grant is denied
      const presetDenied = await req('POST', '/api/agent/mod-folder/md-rename', deployKey, {
        path: slice6ModId,
        file: 'md/one.xml',
        offset: s6One.indexOf('name="TargetCue"') + 'name="Target'.length - 1,
        newName: 'RenamedTargetCue',
      }, { workspaceId: WORKSPACE_ID, operationId: null });

      const caretOffset = s6One.indexOf('name="TargetCue"') + 'name="Target'.length - 1;
      const renamePreview = await req('POST', '/api/agent/mod-folder/md-rename', renameKey, {
        path: slice6ModId,
        file: 'md/one.xml',
        offset: caretOffset,
        newName: 'RenamedTargetCue',
        apply: false,
      }, { workspaceId: WORKSPACE_ID, operationId: null });

      const renameStale = await req('POST', '/api/agent/mod-folder/md-rename', renameKey, {
        path: slice6ModId,
        file: 'md/one.xml',
        offset: caretOffset,
        newName: 'RenamedTargetCue',
        apply: true,
        expectedSha256ByFile: {
          'md/one.xml': '0'.repeat(64),
          'md/two.xml': renamePreview.json?.expectedSha256ByFile?.['md/two.xml'] || '0'.repeat(64),
        },
      }, { workspaceId: WORKSPACE_ID, operationId: null });

      const renameCommit = await req('POST', '/api/agent/mod-folder/md-rename', renameKey, {
        path: slice6ModId,
        file: 'md/one.xml',
        offset: caretOffset,
        newName: 'RenamedTargetCue',
        apply: true,
        expectedSha256ByFile: renamePreview.json?.expectedSha256ByFile,
      }, { workspaceId: WORKSPACE_ID, operationId: null });
      capabilityResponses.set('project.md.rename', renameCommit);

      ok('md_rename_route_enforces_explicit_grant_cas_and_commits_exact_cross_file_edits',
        presetDenied.status === 403 && presetDenied.json?.authorityCode === 'CAPABILITY_NOT_GRANTED'
          && renamePreview.status === 200 && renamePreview.json?.applied === false && renamePreview.json?.editCount === 3
          && renameStale.status === 409 && renameStale.json?.code === 'MD_RENAME_CONFLICT'
          && renameCommit.status === 200 && renameCommit.json?.applied === true
          && fs.readFileSync(path.join(slice6ModDir, 'md', 'one.xml'), 'utf8').includes('name="RenamedTargetCue"')
          && fs.readFileSync(path.join(slice6ModDir, 'md', 'two.xml'), 'utf8').includes('cue="md.Slice6One.RenamedTargetCue"'),
        JSON.stringify({ denied: presetDenied.status, preview: renamePreview.status, stale: renameStale.status, commit: renameCommit.status, body: renameCommit.json }));
    } finally {
      fs.rmSync(slice6ModDir, { recursive: true, force: true });
    }
  }

  // --- #19 P4 SLICE 7: HISTORY RAW BLOB READ & COMPACT CAS WORKSPACE SNAPSHOTS ---
  {
    const slice7ModId = 'slice7_snapshots_mod';
    const slice7ModDir = path.join(safeWorkspace, slice7ModId);
    fs.mkdirSync(slice7ModDir, { recursive: true });
    try {
      const histList = await req('GET', '/api/agent/history?kind=edit&limit=20', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
      const diffRow = (histList.json?.rows || []).find(r => r.revertible === true || Array.isArray(r.files) && r.files.length > 0);
      const rawRes = await req(
        'GET',
        `/api/agent/history/raw?${new URLSearchParams({ id: String(diffRow?.id || ''), which: 'diff' })}`,
        readKey,
        undefined,
        { workspaceId: WORKSPACE_ID, operationId: null },
      );
      capabilityResponses.set('history.raw.read', rawRes);
      const rawBad = await req('GET', '/api/agent/history/raw?id=abc&which=invalid', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
      ok('history_raw_query_route_reads_bounded_blob_and_rejects_invalid_which',
        rawRes.status === 200
          && rawRes.json?.ok === true
          && rawRes.json?.which === 'diff'
          && typeof rawRes.json?.content === 'string'
          && rawBad.status === 400 && rawBad.json?.code === 'CAPABILITY_INPUT_INVALID',
        JSON.stringify({ status: rawRes.status, bad: rawBad.status }));

      const snapMint = await req('POST', '/api/agent/keys', SESSION_TOKEN, {
        label: 'slice7-snapshots-explicit',
        scope: 'write',
        ttl: '1h',
        authorityMode: 'exact',
        capabilityIdentities: [
          'snapshots.create@1',
          'snapshots.delete@1',
          'snapshots.list@1',
          'snapshots.restore@1',
        ],
        allowedEffects: ['read', 'workspace-write', 'filesystem-write', 'delete', 'audit-write', 'audit-retention-delete'],
      }, { workspaceId: WORKSPACE_ID });
      const snapKey = snapMint.json?.token || snapMint.json?.key;

      const presetSnapDenied = await req('GET', `/api/agent/snapshots/list?modId=${slice7ModId}`, deployKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
      const createdSnap = await req('POST', '/api/agent/snapshots/create', snapKey, {
        modId: slice7ModId,
        name: 'Slice 7 Checkpoint',
      }, { workspaceId: WORKSPACE_ID, operationId: null });
      capabilityResponses.set('snapshots.create', createdSnap);

      const listedSnaps = await req('GET', `/api/agent/snapshots/list?modId=${slice7ModId}`, snapKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
      capabilityResponses.set('snapshots.list', listedSnaps);

      const wsCurrent = await req('GET', '/api/agent/workspace', SESSION_TOKEN, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
      const restoredSnap = await req('POST', '/api/agent/snapshots/restore', snapKey, {
        operationId: 'op_slice7_snapshot_restore_1',
        modId: slice7ModId,
        snapshotName: createdSnap.json?.snapshotName,
        expectedHead: wsCurrent.json?.workspaceHash,
        expectedSnapshotHash: wsCurrent.json?.snapshotHash,
      }, { workspaceId: WORKSPACE_ID, operationId: null });
      capabilityResponses.set('snapshots.restore', restoredSnap);

      const staleDelSnap = await req('POST', '/api/agent/snapshots/delete', snapKey, {
        modId: slice7ModId,
        snapshotName: createdSnap.json?.snapshotName,
        expectedSha256: '0'.repeat(64),
      }, { workspaceId: WORKSPACE_ID, operationId: null });
      const deletedSnap = await req('POST', '/api/agent/snapshots/delete', snapKey, {
        modId: slice7ModId,
        snapshotName: createdSnap.json?.snapshotName,
        expectedSha256: createdSnap.json?.sha256,
      }, { workspaceId: WORKSPACE_ID, operationId: null });
      capabilityResponses.set('snapshots.delete', deletedSnap);

      ok('snapshots_routes_enforce_explicit_grant_cas_compact_metadata_and_reversible_delete',
        presetSnapDenied.status === 403 && presetSnapDenied.json?.authorityCode === 'CAPABILITY_NOT_GRANTED'
          && createdSnap.status === 200 && createdSnap.json?.ok === true && createdSnap.json?.recovery?.operation === 'undo-create'
          && listedSnaps.status === 200 && listedSnaps.json?.total === 1 && listedSnaps.json?.snapshots?.[0]?.workspace === undefined
          && restoredSnap.status === 200 && restoredSnap.json?.status === 'SUCCESS' && restoredSnap.json?.detail === 'compact' && restoredSnap.json?.workspace === undefined
          && staleDelSnap.status === 409 && staleDelSnap.json?.code === 'SNAPSHOT_CHANGED'
          && deletedSnap.status === 200 && deletedSnap.json?.recovery?.operation === 'delete-file',
        JSON.stringify({ denied: presetSnapDenied.status, create: createdSnap.status, list: listedSnaps.status, restore: restoredSnap.status, staleDel: staleDelSnap.status, del: deletedSnap.status }));

      // --- #19 P4 Slice 8: Steam release build, check, and apply-adoption explicit-grant routes ---
      const slice8ModId = 'slice8_steam_mod';
      const slice8ModDir = path.join(safeWorkspace, slice8ModId);
      fs.mkdirSync(path.join(slice8ModDir, 'md'), { recursive: true });
      fs.mkdirSync(path.join(slice8ModDir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(slice8ModDir, 'content.xml'), `<?xml version="1.0" encoding="utf-8"?>\n<content id="${slice8ModId}" name="Slice 8 Steam Mod" version="100" date="2026-11-24" author="Forge Route Test" description="Slice 8 Steam explicit-grant fixture"/>\n`, 'utf8');
      fs.writeFileSync(path.join(slice8ModDir, 'md', 'main.xml'), '<?xml version="1.0" encoding="utf-8"?>\n<mdscript name="Slice8Steam"><cues><cue name="Init"><actions/></cue></cues></mdscript>\n', 'utf8');
      fs.writeFileSync(path.join(slice8ModDir, 'assets', 'payload.txt'), 'slice8 steam payload\n', 'utf8');
      fs.writeFileSync(path.join(slice8ModDir, 'preview.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0xd0, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]));
      try {
        const presetSteamDenied = await req('POST', '/api/agent/release/steam/build', deployKey, { path: slice8ModId }, { workspaceId: WORKSPACE_ID, operationId: null });
        const steamMint = await req('POST', '/api/agent/keys', SESSION_TOKEN, {
          label: 'slice8-steam-explicit',
          scope: 'deploy',
          ttl: '1h',
          authorityMode: 'exact',
          capabilityIdentities: [
            'release.steam.adopt@1',
            'release.steam.prepare@1',
            'release.steam.verify@1',
          ],
          allowedEffects: ['read', 'analyze', 'filesystem-write', 'package', 'delete', 'audit-write', 'audit-retention-delete'],
        }, { workspaceId: WORKSPACE_ID });
        const steamKey = steamMint.json?.token || steamMint.json?.key;

        const steamBuilt = await req('POST', '/api/agent/release/steam/build', steamKey, {
          path: slice8ModId,
          bump: 'patch',
          previewFile: 'preview.jpg',
        }, { workspaceId: WORKSPACE_ID, operationId: null });
        capabilityResponses.set('release.steam.prepare', steamBuilt);

        const stagedSteamManifest = path.join(safeWorkspace, '.forge-builds', 'releases', 'steam', slice8ModId, 'content.xml');
        fs.writeFileSync(stagedSteamManifest, fs.readFileSync(stagedSteamManifest, 'utf8').replace(`id="${slice8ModId}"`, 'id="ws_11223344"'), 'utf8');

        const steamChecked = await req('POST', '/api/agent/release/steam/check', steamKey, {
          modId: slice8ModId,
        }, { workspaceId: WORKSPACE_ID, operationId: null });
        capabilityResponses.set('release.steam.verify', steamChecked);

        const steamAdoptPreview = await req('POST', '/api/agent/release/steam/apply-adoption', steamKey, {
          modId: slice8ModId,
          apply: false,
        }, { workspaceId: WORKSPACE_ID, operationId: null });
        const steamAdopted = await req('POST', '/api/agent/release/steam/apply-adoption', steamKey, {
          modId: slice8ModId,
          apply: true,
          expectedSourceSha256: steamAdoptPreview.json?.beforeSha256,
          expectedWorkshopId: 'ws_11223344',
          expectedBindingHash: steamAdoptPreview.json?.bindingHash,
        }, { workspaceId: WORKSPACE_ID, operationId: null });
        capabilityResponses.set('release.steam.adopt', steamAdopted);

        ok('steam_explicit_grant_routes_redact_host_paths_and_enforce_cas_adoption',
          presetSteamDenied.status === 403 && presetSteamDenied.json?.authorityCode === 'CAPABILITY_NOT_GRANTED'
            && steamBuilt.status === 200 && steamBuilt.json?.ok === true && steamBuilt.json?.targetFolder === slice8ModId && !JSON.stringify(steamBuilt.json).includes(safeWorkspace)
            && steamChecked.status === 200 && steamChecked.json?.status === 'VERIFIED_AFTER_WORKSHOP_TOOL' && !JSON.stringify(steamChecked.json).includes(safeWorkspace)
            && steamAdopted.status === 200 && steamAdopted.json?.status === 'VERIFIED_AND_ADOPTED' && !JSON.stringify(steamAdopted.json).includes(safeWorkspace),
          JSON.stringify({ denied: presetSteamDenied.status, build: steamBuilt.status, check: steamChecked.status, adopt: steamAdopted.status }));
      } finally {
        fs.rmSync(slice8ModDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(slice7ModDir, { recursive: true, force: true });
    }
  }

  // --- #19 P4 SLICE 10: CONTRACTS, EXTENSION FILE READ, PATCH BASE/XPATH COMPLETE, COVERAGE & UI LUA ---
  {
    const slice10ExtId = 'slice10_ext_fixture';
    const slice10ExtDir = path.join(gameRoot, 'extensions', slice10ExtId);
    fs.mkdirSync(path.join(slice10ExtDir, 'md'), { recursive: true });
    fs.mkdirSync(path.join(slice10ExtDir, 'libraries'), { recursive: true });
    fs.writeFileSync(path.join(slice10ExtDir, 'content.xml'), `<content id="${slice10ExtId}" name="Slice 10 Ext" version="100" enabled="1"/>\n`, 'utf8');
    fs.writeFileSync(path.join(slice10ExtDir, 'md', 'api.xml'), '<mdscript name="Slice10Api"><cues><cue name="Register_Mod"/></cues></mdscript>\n', 'utf8');
    fs.writeFileSync(path.join(slice10ExtDir, 'libraries', 'slice10_base.xml'), '<wares><ware id="slice10_ware" name="Slice 10 Ware"/></wares>\n', 'utf8');
    try {
      const regRes = await req('GET', '/api/agent/external-api/registry?full=0', readKey);
      capabilityResponses.set('contracts.registry.read', regRes);
      const regBad = await req('GET', '/api/agent/external-api/registry?full=invalid', readKey);

      const deriveRes = await req('GET', `/api/agent/external-api/derive-draft?ext=${slice10ExtId}`, readKey);
      capabilityResponses.set('contracts.derive', deriveRes);
      const deriveMissing = await req('GET', '/api/agent/external-api/derive-draft?ext=missing_slice10_ext', readKey);

      const extFileRes = await req('GET', `/api/agent/extensions/file?path=${encodeURIComponent(`${slice10ExtId}/md/api.xml`)}`, readKey);
      capabilityResponses.set('extensions.file.read', extFileRes);
      const extFileBad = await req('GET', `/api/agent/extensions/file?path=${encodeURIComponent(`${slice10ExtId}/../../escape.xml`)}`, readKey);

      const patchBaseRes = await req('GET', '/api/agent/patch/base-content?targetFile=libraries%2Fslice10_base.xml', readKey);
      capabilityResponses.set('patch.base.read', patchBaseRes);
      const patchBaseBad = await req('GET', '/api/agent/patch/base-content?targetFile=..%2Fescape.xml', readKey);

      const xpathRes = await req('POST', '/api/agent/patch/xpath-complete', readKey, {
        path: 'libraries/factions.xml',
        selector: '/factions/',
        cursor: 10,
        limit: 20,
      }, { operationId: null });
      capabilityResponses.set('patch.xpath.complete', xpathRes);
      const xpathBad = await req('POST', '/api/agent/patch/xpath-complete', readKey, {
        path: 'libraries/factions.xml',
        selector: '/factions/',
        cursor: 10,
        unexpected: true,
      }, { operationId: null });

      const covRes = await req('GET', '/api/agent/reference/coverage', readKey);
      capabilityResponses.set('reference.coverage.read', covRes);
      const covBad = await req('GET', '/api/agent/reference/coverage?unexpected=1', readKey);

      const overrideOrdersAnon = await req('GET', '/api/agent/reference/override-orders', null);
      const overrideOrdersRes = await req('GET', '/api/agent/reference/override-orders', readKey);
      capabilityResponses.set('reference.override.orders.read', overrideOrdersRes);
      const overrideOrdersBad = await req('GET', '/api/agent/reference/override-orders?scriptKind=bogus', readKey);
      const overrideOrdersExtra = await req('GET', '/api/agent/reference/override-orders?unexpected=1', readKey);

      const aiScriptsAnon = await req('GET', '/api/agent/reference/aiscripts', null);
      const aiScriptsRes = await req('GET', '/api/agent/reference/aiscripts?orderOnly=1', readKey);
      capabilityResponses.set('reference.aiscripts.read', aiScriptsRes);
      const aiScriptsBadOrder = await req('GET', '/api/agent/reference/aiscripts?orderOnly=maybe', readKey);
      const aiScriptsBadLimit = await req('GET', '/api/agent/reference/aiscripts?limit=999', readKey);
      const aiScriptsExtra = await req('GET', '/api/agent/reference/aiscripts?unexpected=1', readKey);
      ok('reference.aiscripts.read exposes canonical AI scripts and <order> headers (#63 FF-24)',
        aiScriptsAnon.status === 401
          && aiScriptsRes.status === 200
          && aiScriptsRes.json?.ok === true
          && typeof aiScriptsRes.json?.generation === 'string'
          && aiScriptsRes.json.generation.length > 0
          && aiScriptsRes.json.generation.length <= 128
          && !aiScriptsRes.json.generation.includes('\n')
          && typeof aiScriptsRes.json?.total === 'number'
          && typeof aiScriptsRes.json?.orderCount === 'number'
          && Array.isArray(aiScriptsRes.json?.items)
          && aiScriptsRes.json.items.every(item => item.order !== null)
          && !JSON.stringify(aiScriptsRes.json).includes(gameRoot)
          && aiScriptsBadOrder.status === 400 && aiScriptsBadOrder.json?.code === 'CAPABILITY_INPUT_INVALID'
          && aiScriptsBadLimit.status === 400 && aiScriptsBadLimit.json?.code === 'CAPABILITY_INPUT_INVALID'
          && aiScriptsExtra.status === 400 && aiScriptsExtra.json?.code === 'CAPABILITY_INPUT_INVALID',
        JSON.stringify({ anon: aiScriptsAnon.status, ok: aiScriptsRes.status, total: aiScriptsRes.json?.total, orders: aiScriptsRes.json?.orderCount }));

      const snipRes = await req('GET', '/api/agent/ui/lua-snippets', readKey);
      capabilityResponses.set('ui.lua.snippets.read', snipRes);

      const uiPreviewInlineRes = await req('POST', '/api/agent/ui/preview', deployKey, {
        mode: 'inline',
        path: 'ui/addons/dogfood/tab_orders.lua',
        content: [
          'local M = {}',
          'function M.renderTab(frame, headerTitle)',
          '  local tbl = frame:addTable(2, { width = 480, reserveScrollBar = false, scaling = false })',
          '  local row = tbl:addRow(false, { scaling = false })',
          '  row[1]:createText(headerTitle, { height = 20, scaling = false })',
          '  row[2]:createText("Ready", { height = 20, scaling = false })',
          'end',
          'return M',
        ].join('\n'),
        fixture: { samples: { headerTitle: 'Chain of Command' } },
      }, { operationId: null });
      capabilityResponses.set('ui.lua.preview', uiPreviewInlineRes);
      ok('ui.lua.preview deploy-scope shared-frame tab preview (#59 FF-20)',
        uiPreviewInlineRes.status === 200
          && uiPreviewInlineRes.json?.ok === true
          && uiPreviewInlineRes.json?.schema === 'forge.x4-ui-preview.v1'
          && uiPreviewInlineRes.json?.previewHarness === 'shared-frame-parameter'
          && uiPreviewInlineRes.json?.layout?.tableCount === 1
          && uiPreviewInlineRes.json?.layout?.tables?.[0]?.line === 3
          && uiPreviewInlineRes.json?.layout?.appliedSamples === 1,
        JSON.stringify({ status: uiPreviewInlineRes.status, harness: uiPreviewInlineRes.json?.previewHarness, tables: uiPreviewInlineRes.json?.layout?.tableCount }));

      const uiPreviewExtraField = await req('POST', '/api/agent/ui/preview', readKey, {
        mode: 'inline',
        content: 'local x = 1',
        unknownField: true,
      }, { operationId: null });
      ok('ui.lua.preview rejects unknown body fields with CAPABILITY_INPUT_INVALID',
        uiPreviewExtraField.status === 400 && uiPreviewExtraField.json?.code === 'CAPABILITY_INPUT_INVALID',
        JSON.stringify(uiPreviewExtraField.json));

      const uiPreviewTraversal = await req('POST', '/api/agent/ui/preview', readKey, {
        mode: 'workspace',
        path: '../outside.lua',
      }, { operationId: null });
      ok('ui.lua.preview rejects path traversal',
        uiPreviewTraversal.status === 403 && uiPreviewTraversal.json?.code === 'PATH_TRAVERSAL_FORBIDDEN',
        JSON.stringify(uiPreviewTraversal.json));

      const harvestRes = await req('GET', '/api/agent/ui/vanilla-harvest?limit=5', readKey);
      capabilityResponses.set('ui.vanilla.harvest', harvestRes);
      const harvestBad = await req('GET', '/api/agent/ui/vanilla-harvest?limit=99', readKey);

      ok('slice10_authoring_patch_extension_and_coverage_routes_redact_host_paths_and_validate_inputs',
        regRes.status === 200 && regRes.json?.ok === true && regBad.status === 400
          && deriveRes.status === 200 && ['extensions', 'filesystem'].includes(deriveRes.json?.sourceKind) && !JSON.stringify(deriveRes.json).includes(gameRoot)
          && deriveMissing.status === 404 && !JSON.stringify(deriveMissing.json).includes(gameRoot)
          && extFileRes.status === 200 && extFileRes.json?.source === 'loose' && !JSON.stringify(extFileRes.json).includes(gameRoot) && extFileBad.status === 400
          && patchBaseRes.status === 200 && patchBaseRes.json?.sourceKind === 'extension-loose' && !JSON.stringify(patchBaseRes.json).includes(gameRoot) && patchBaseBad.status === 400
          && xpathRes.status === 200 && xpathRes.json?.ok === true && Array.isArray(xpathRes.json?.items) && xpathBad.status === 400
          && (covRes.status === 200 || covRes.status === 202) && covRes.json?.ok === true && !JSON.stringify(covRes.json).includes(safeWorkspace) && !JSON.stringify(covRes.json).includes(referenceRoot) && covBad.status === 400
          && overrideOrdersAnon.status === 401 && overrideOrdersRes.status === 200 && overrideOrdersRes.json?.ok === true && Array.isArray(overrideOrdersRes.json?.items) && !JSON.stringify(overrideOrdersRes.json).includes(referenceRoot) && overrideOrdersBad.status === 400 && overrideOrdersExtra.status === 400
          && snipRes.status === 200 && snipRes.json?.ok === true && Array.isArray(snipRes.json?.snippets)
          && harvestRes.status === 200 && harvestRes.json?.ok === true && harvestBad.status === 400,
        JSON.stringify({
          reg: regRes.status,
          derive: deriveRes.status,
          deriveSource: deriveRes.json?.sourceKind,
          extFile: extFileRes.status,
          patchBase: patchBaseRes.status,
          xpath: xpathRes.status,
          cov: covRes.status,
          snip: snipRes.status,
          harvest: harvestRes.status,
        }));
    } finally {
      fs.rmSync(slice10ExtDir, { recursive: true, force: true });
    }
  }

  // --- #19 P4 SLICE 11: HELP KNOWLEDGE, SANITIZED BUG REPORT & RUNTIME PROBES ---
  {
    const debugLogFile = path.join(gameRoot, 'debuglog.txt');
    const previousDebugLog = fs.existsSync(debugLogFile) ? fs.readFileSync(debugLogFile, 'utf8') : '';
    fs.writeFileSync(debugLogFile, `${previousDebugLog}\n[=ERROR=] 12.5 FORGE-STATE player {"credits": 75000, "sector": "Argon Prime"}\n`, 'utf8');
    try {
      const knowRes = await req('GET', '/api/agent/help/knowledge?section=wiki&category=luaui&q=kuertee', readKey);
      capabilityResponses.set('help.knowledge.read', knowRes);
      const knowBad = await req('GET', '/api/agent/help/knowledge?section=invalid', readKey);

      const bugRes = await req('POST', '/api/agent/help/bug-report', readKey, {
        title: 'Route Slice 11 Bug Report',
        description: `Token x4fk_0123456789abcdef0123456789abcdef from ${gameRoot}\\X4.exe`,
        extraContext: { HostPath: `${safeWorkspace}\\mod` },
      }, { workspaceId: WORKSPACE_ID, operationId: null });
      capabilityResponses.set('help.bug.report', bugRes);
      const bugBad = await req('POST', '/api/agent/help/bug-report', readKey, { title: '' }, { operationId: null });

      const healthRes = await req('GET', '/api/agent/runtime/health-card', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
      capabilityResponses.set('runtime.health.read', healthRes);
      const healthNoWs = await req('GET', '/api/agent/runtime/health-card', SESSION_TOKEN, undefined, { workspaceId: '', operationId: null });

      const probeRes = await req('POST', '/api/agent/runtime/probe-preview', readKey, {
        topics: [{ topic: 'fleet', fields: [{ key: 'ships', expression: 'player.numships' }] }],
      }, { operationId: null });
      capabilityResponses.set('runtime.probe.preview', probeRes);
      const probeBad = await req('POST', '/api/agent/runtime/probe-preview', readKey, { unexpected: 1 }, { operationId: null });

      const stateRes = await req('GET', '/api/agent/runtime/forge-state?topic=player', readKey);
      capabilityResponses.set('runtime.state.read', stateRes);
      const stateBad = await req('GET', '/api/agent/runtime/forge-state?unexpected=1', readKey);

      ok('slice11_help_knowledge_bug_report_and_runtime_probe_routes_redact_secrets_and_host_paths',
        knowRes.status === 200 && knowRes.json?.ok === true && knowRes.json?.wikiTopics?.length === 1 && knowBad.status === 400
          && bugRes.status === 200 && bugRes.json?.ok === true && !JSON.stringify(bugRes.json).includes('x4fk_0123') && !JSON.stringify(bugRes.json).includes(gameRoot) && !JSON.stringify(bugRes.json).includes(safeWorkspace) && bugBad.status === 400
          && healthRes.status === 200 && healthRes.json?.ok === true && healthRes.json?.rows?.length === 10 && !JSON.stringify(healthRes.json).includes(gameRoot) && !JSON.stringify(healthRes.json).includes(safeWorkspace) && healthNoWs.status === 400
          && probeRes.status === 200 && probeRes.json?.ok === true && probeRes.json?.readOnly === true && String(probeRes.json?.md || '').includes('FORGE-STATE fleet {') && probeBad.status === 400
          && stateRes.status === 200 && stateRes.json?.ok === true && stateRes.json?.available === true && stateRes.json?.topics?.[0]?.data?.credits === 75000 && !JSON.stringify(stateRes.json).includes(gameRoot) && stateBad.status === 400,
        JSON.stringify({
          know: knowRes.status,
          bug: bugRes.status,
          health: healthRes.status,
          healthNoWs: healthNoWs.status,
          probe: probeRes.status,
          state: stateRes.status,
        }));
    } finally {
      fs.writeFileSync(debugLogFile, previousDebugLog, 'utf8');
    }
  }

  // --- #19 P4 SLICE 12: WORKSPACE DOMAIN MODEL READ & CAS AUTHORING ---
  {
    const domRead = await req('GET', '/api/agent/workspace/domain?domain=libraries', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('workspace.domain.read', domRead);
    const domReadBadDomain = await req('GET', '/api/agent/workspace/domain?domain=bogus', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    const domReadBadQuery = await req('GET', '/api/agent/workspace/domain?domain=libraries&extra=1', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });

    const presetWriteDenied = await req('POST', '/api/agent/workspace/domain', writeKey, {
      domain: 'translations',
      changes: { tFiles: [] },
      apply: false,
    }, { workspaceId: WORKSPACE_ID, operationId: null });

    const domainWriterMint = await mkKey('deploy', {
      label: 'slice12-domain-writer',
      authorityMode: 'exact',
      capabilityIdentities: ['history.list@2', 'history.revert@2', 'workspace.domain.read@2', 'workspace.domain.write@2'],
      allowedEffects: ['read', 'audit-write', 'audit-retention-delete', 'workspace-write', 'filesystem-write', 'deploy', 'delete'],
    });
    const domainWriterKey = domainWriterMint.token;

    const crossDomainBad = await req('POST', '/api/agent/workspace/domain', domainWriterKey, {
      domain: 'translations',
      changes: { wares: [] },
      apply: false,
    }, { workspaceId: WORKSPACE_ID, operationId: null });

    const forceBad = await req('POST', '/api/agent/workspace/domain', domainWriterKey, {
      domain: 'translations',
      changes: { tFiles: [] },
      force: true,
    }, { workspaceId: WORKSPACE_ID, operationId: null });

    const previewRes = await req('POST', '/api/agent/workspace/domain', domainWriterKey, {
      domain: 'translations',
      changes: {
        tFiles: [{
          languageId: '44',
          fileName: '0001-l044.xml',
          pages: [{ id: '99100', title: 'Slice 12', items: [{ id: '1', value: 'Hello Forge Domain' }] }],
        }],
      },
      apply: false,
    }, { workspaceId: WORKSPACE_ID, operationId: null });

    const staleRes = await req('POST', '/api/agent/workspace/domain', domainWriterKey, {
      domain: 'translations',
      changes: {
        tFiles: [{
          languageId: '44',
          fileName: '0001-l044.xml',
          pages: [{ id: '99100', title: 'Slice 12', items: [{ id: '1', value: 'Hello Forge Domain' }] }],
        }],
      },
      apply: true,
      operationId: 'op_slice12_domain_stale',
      expectedHead: '0'.repeat(16),
      expectedSnapshotHash: domRead.json?.snapshotHash,
    }, { workspaceId: WORKSPACE_ID, operationId: 'op_slice12_domain_stale' });

    const applyRes = await req('POST', '/api/agent/workspace/domain', domainWriterKey, {
      domain: 'translations',
      changes: {
        tFiles: [{
          languageId: '44',
          fileName: '0001-l044.xml',
          pages: [{ id: '99100', title: 'Slice 12', items: [{ id: '1', value: 'Hello Forge Domain' }] }],
        }],
      },
      apply: true,
      operationId: 'op_slice12_domain_apply',
      expectedHead: domRead.json?.workspaceHash,
      expectedSnapshotHash: domRead.json?.snapshotHash,
    }, { workspaceId: WORKSPACE_ID, operationId: 'op_slice12_domain_apply' });
    capabilityResponses.set('workspace.domain.write', applyRes);

    const histAfter = await req('GET', '/api/agent/history?kind=workspace&limit=5', domainWriterKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    const revertRow = (histAfter.json?.rows || []).find(r => r.revertible === true && String(r.title || '').includes('translations domain model'));
    const revertRes = revertRow
      ? await req('POST', '/api/agent/history/revert', domainWriterKey, { id: revertRow.id }, { workspaceId: WORKSPACE_ID, operationId: 'op_slice12_domain_revert' })
      : { status: 0, json: null };
    const tFilesAfterUndo = await req('GET', '/api/agent/workspace/domain?domain=translations', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });

    ok('slice12_workspace_domain_read_and_cas_write_routes_isolate_domains_and_undo_cleanly',
      domRead.status === 200 && domRead.json?.ok === true && domRead.json?.domain === 'libraries' && !JSON.stringify(domRead.json).includes(safeWorkspace)
        && domReadBadDomain.status === 400 && domReadBadQuery.status === 400
        && presetWriteDenied.status === 403 && presetWriteDenied.json?.authorityCode === 'CAPABILITY_NOT_GRANTED'
        && crossDomainBad.status === 400 && forceBad.status === 400
        && previewRes.status === 200 && previewRes.json?.applied === false && previewRes.json?.data?.tFiles?.length === 1
        && staleRes.status === 409 && staleRes.json?.error === 'head_conflict'
        && applyRes.status === 200 && applyRes.json?.applied === true && applyRes.json?.receipt?.status === 'committed' && applyRes.json?.recovery?.kind === 'workspace'
        && revertRes.status === 200 && revertRes.json?.ok === true
        && (tFilesAfterUndo.json?.data?.tFiles || []).length === 0,
      JSON.stringify({
        domRead: domRead.status,
        presetWriteDenied: presetWriteDenied.status,
        crossDomainBad: crossDomainBad.status,
        forceBad: forceBad.status,
        preview: previewRes.status,
        stale: staleRes.status,
        apply: applyRes.status,
        revert: revertRes.status,
        tFilesAfterUndo: tFilesAfterUndo.json?.data?.tFiles?.length,
      }));
  }

  {
    const aiUsageRes = await req('GET', '/api/agent/ai/usage', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('ai.usage.read', aiUsageRes);
    const aiUsageBadQuery = await req('GET', '/api/agent/ai/usage?extra=1', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });

    const glueSampleRes = await req('POST', '/api/agent/external-api/glue-preview', readKey, { mode: 'sample' }, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('contracts.glue.preview', glueSampleRes);
    const glueWsRes = await req('POST', '/api/agent/external-api/glue-preview', readKey, { mode: 'workspace' }, { workspaceId: WORKSPACE_ID, operationId: null });
    const glueBadBody = await req('POST', '/api/agent/external-api/glue-preview', readKey, { mode: 'inline' }, { workspaceId: WORKSPACE_ID, operationId: null });
    const glueBadExtra = await req('POST', '/api/agent/external-api/glue-preview', readKey, { mode: 'sample', unexpected: true }, { workspaceId: WORKSPACE_ID, operationId: null });

    const patchSelftestRes = await req('GET', '/api/agent/patch/audit?mode=selftest', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    const patchWsRes = await req('GET', '/api/agent/patch/audit?mode=workspace', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('patch.audit.read', patchWsRes);
    const patchBadMode = await req('GET', '/api/agent/patch/audit?mode=bogus', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });

    const schemaInspectRes = await req('GET', '/api/agent/schema/domain?refresh=1&limit=10', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('schema.domain.inspect', schemaInspectRes);
    const schemaMissingRes = await req('GET', '/api/agent/schema/domain?domain=missing_domain_xyz', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    const schemaBadLimit = await req('GET', '/api/agent/schema/domain?limit=501', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });

    const contractDomRead = await req('GET', '/api/agent/workspace/domain?domain=integration_contract', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });

    ok('slice13_contract_glue_patch_audit_schema_domain_and_ai_usage_routes_redact_host_paths',
      aiUsageRes.status === 200 && aiUsageRes.json?.ok === true && typeof aiUsageRes.json?.meterAvailable === 'boolean' && aiUsageBadQuery.status === 400
        && glueSampleRes.status === 200 && glueSampleRes.json?.available === true && glueSampleRes.json?.errorCount === 0 && String(glueSampleRes.json?.lua || '').includes('myai.get_status')
        && glueWsRes.status === 200 && typeof glueWsRes.json?.available === 'boolean'
        && glueBadBody.status === 400 && glueBadExtra.status === 400
        && patchSelftestRes.status === 200 && patchSelftestRes.json?.pass === true && patchSelftestRes.json?.summary?.resolved === 1
        && patchWsRes.status === 200 && patchWsRes.json?.ok === true && !JSON.stringify(patchWsRes.json).includes(safeWorkspace) && patchBadMode.status === 400
        && schemaInspectRes.status === 200 && schemaInspectRes.json?.ok === true && !JSON.stringify(schemaInspectRes.json).includes(tmp)
        && schemaMissingRes.status === 404 && schemaMissingRes.json?.code === 'SCHEMA_DOMAIN_NOT_FOUND' && !JSON.stringify(schemaMissingRes.json).includes(tmp)
        && schemaBadLimit.status === 400
        && contractDomRead.status === 200 && contractDomRead.json?.domain === 'integration_contract',
      JSON.stringify({
        aiUsage: aiUsageRes.status,
        glueSample: glueSampleRes.status,
        glueWs: glueWsRes.status,
        patchSelftest: patchSelftestRes.status,
        patchWs: patchWsRes.status,
        schemaInspect: schemaInspectRes.status,
        schemaMissing: schemaMissingRes.status,
        contractDomRead: contractDomRead.status,
      }));
  }

  {
    const manifestPageRes = await req('GET', '/api/agent/reference/manifest?limit=5&offset=0', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('reference.manifest.list', manifestPageRes);
    const manifestBadLimit = await req('GET', '/api/agent/reference/manifest?limit=501', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    const manifestBadQuery = await req('GET', '/api/agent/reference/manifest?extra=1', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });

    const bridgeStateRes = await req('GET', '/api/agent/runtime/bridge-state', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('runtime.bridge.read', bridgeStateRes);
    const bridgeBadQuery = await req('GET', '/api/agent/runtime/bridge-state?extra=1', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });

    const ctrlStatusRes = await req('GET', '/api/agent/runtime/control-status', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('runtime.control.read', ctrlStatusRes);
    const ctrlBadQuery = await req('GET', '/api/agent/runtime/control-status?extra=1', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });

    const cueTelemetryRes = await req('POST', '/api/agent/runtime/cue-telemetry', readKey, { cueNames: ['Init_Cue'] }, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('runtime.cue.telemetry', cueTelemetryRes);
    const cueTelemetryWsRes = await req('POST', '/api/agent/runtime/cue-telemetry', readKey, {}, { workspaceId: WORKSPACE_ID, operationId: null });
    const cueTelemetryBadBody = await req('POST', '/api/agent/runtime/cue-telemetry', readKey, { cueNames: [] }, { workspaceId: WORKSPACE_ID, operationId: null });

    const gameLogRes = await req('GET', '/api/agent/runtime/game-log', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('runtime.gamelog.read', gameLogRes);
    const gameLogBadMod = await req('GET', '/api/agent/runtime/game-log?modId=../escape', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });

    ok('slice14_reference_manifest_and_runtime_diagnostics_routes_redact_host_paths',
      (manifestPageRes.status === 200 || manifestPageRes.status === 202)
        && manifestPageRes.json?.ok === true
        && !JSON.stringify(manifestPageRes.json).includes(referenceRoot)
        && !JSON.stringify(manifestPageRes.json).includes(dataDir)
        && manifestBadLimit.status === 400 && manifestBadQuery.status === 400
        && bridgeStateRes.status === 200 && bridgeStateRes.json?.ok === true && bridgeBadQuery.status === 400
        && ctrlStatusRes.status === 200 && ctrlStatusRes.json?.ok === true && ctrlStatusRes.json?.workspaceId === WORKSPACE_ID
        && !JSON.stringify(ctrlStatusRes.json).includes(tmp) && ctrlBadQuery.status === 400
        && cueTelemetryRes.status === 200 && cueTelemetryRes.json?.ok === true && cueTelemetryRes.json?.logPath === undefined
        && cueTelemetryWsRes.status === 200 && cueTelemetryBadBody.status === 400
        && gameLogRes.status === 200 && gameLogRes.json?.ok === true && gameLogRes.json?.selectedLogPath === undefined
        && gameLogRes.json?.checkedPaths === undefined && !JSON.stringify(gameLogRes.json).includes(tmp)
        && gameLogBadMod.status === 400,
      JSON.stringify({
        manifestPage: manifestPageRes.status,
        bridgeState: bridgeStateRes.status,
        ctrlStatus: ctrlStatusRes.status,
        cueTelemetry: cueTelemetryRes.status,
        gameLog: gameLogRes.status,
      }));
  }

  {
    const studioPrefsRes = await req('GET', '/api/agent/studio/preferences', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('studio.preferences.read', studioPrefsRes);
    const studioPrefsBadQuery = await req('GET', '/api/agent/studio/preferences?extra=1', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    const studioRawDenied = await req('GET', '/api/studio/layout', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });

    const nodeDiagWsRes = await req('POST', '/api/agent/workspace/node-diagnostics', readKey, {}, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('workspace.nodes.diagnose', nodeDiagWsRes);
    const nodeDiagBadMix = await req('POST', '/api/agent/workspace/node-diagnostics', readKey, { mode: 'workspace', nodes: [] }, { workspaceId: WORKSPACE_ID, operationId: null });

    const simInlineRes = await req('POST', '/api/agent/workspace/simulate', readKey, {
      mode: 'inline',
      seed: { $threat: 2 },
      nodes: [
        { id: 'c1', type: 'cue', xmlTag: 'cue', label: 'Gate', properties: { name: 'Gate' } },
        { id: 'k1', type: 'condition', xmlTag: 'check_value', label: 'Chk', properties: { value: '$threat ge 10' } },
      ],
      links: [{ id: 'l1', sourceNodeId: 'c1', sourcePortId: 'out_cond', targetNodeId: 'k1', targetPortId: 'in_cond' }],
    }, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('workspace.graph.simulate', simInlineRes);
    const simBadSeed = await req('POST', '/api/agent/workspace/simulate', readKey, { mode: 'workspace', seed: { $bad: { nested: 1 } } }, { workspaceId: WORKSPACE_ID, operationId: null });

    const criticWsRes = await req('POST', '/api/agent/workspace/critic', readKey, {}, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('workspace.graph.critic', criticWsRes);
    const criticBadExtra = await req('POST', '/api/agent/workspace/critic', readKey, { extra: true }, { workspaceId: WORKSPACE_ID, operationId: null });

    const explainWsRes = await req('POST', '/api/agent/workspace/explain', readKey, {}, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('workspace.graph.explain', explainWsRes);
    const explainDiagRes = await req('POST', '/api/agent/workspace/explain', readKey, {
      mode: 'diagnostic',
      diagnostic: { code: 'md_lua.conversation_menu_without_deferred_redraw', severity: 'warning', message: 'Conversation menu opened without deferred redraw.' },
    }, { workspaceId: WORKSPACE_ID, operationId: null });
    const explainBadDiag = await req('POST', '/api/agent/workspace/explain', readKey, {
      mode: 'diagnostic',
      diagnostic: { severity: 'fatal', message: 'bad' },
    }, { workspaceId: WORKSPACE_ID, operationId: null });

    ok('slice15_studio_preferences_and_deterministic_md_graph_routes_preserve_session_boundary',
      studioPrefsRes.status === 200 && studioPrefsRes.json?.ok === true && studioPrefsRes.json?.layout?.version === 1
        && studioPrefsRes.json?.releasePreferences?.mode === 'guided' && !JSON.stringify(studioPrefsRes.json).includes(tmp)
        && studioPrefsBadQuery.status === 400
        && studioRawDenied.status === 403 && studioRawDenied.json?.authorityCode === 'STUDIO_SESSION_REQUIRED'
        && nodeDiagWsRes.status === 200 && nodeDiagWsRes.json?.ok === true && nodeDiagBadMix.status === 400
        && simInlineRes.status === 200 && simInlineRes.json?.ok === true
        && Array.isArray(simInlineRes.json?.findings) && simInlineRes.json.findings.some(f => f.kind === 'never_satisfiable_cue')
        && simBadSeed.status === 400
        && criticWsRes.status === 200 && criticWsRes.json?.ok === true && criticBadExtra.status === 400
        && explainWsRes.status === 200 && explainWsRes.json?.mode === 'workspace' && typeof explainWsRes.json?.summary === 'string'
        && explainDiagRes.status === 200 && explainDiagRes.json?.mode === 'diagnostic' && typeof explainDiagRes.json?.explanation?.why === 'string'
        && explainBadDiag.status === 400,
      JSON.stringify({
        studioPrefs: studioPrefsRes.status,
        studioRawDenied: studioRawDenied.status,
        nodeDiagWs: nodeDiagWsRes.status,
        simInline: simInlineRes.status,
        criticWs: criticWsRes.status,
        explainWs: explainWsRes.status,
        explainDiag: explainDiagRes.status,
      }));

    // #49: TTL-bounded driver session lease coordination across Agent API, status, and Studio owner override.
    const leaseReadIdle = await req('GET', '/api/agent/lease', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('session.lease.read', leaseReadIdle);
    const readKeyDeniedManage = await req('POST', '/api/agent/lease', readKey, { action: 'acquire', driver: 'read-agent' }, { workspaceId: WORKSPACE_ID, operationId: null });
    const leaseAcquireWrite = await req('POST', '/api/agent/lease', writeKey, {
      action: 'acquire',
      driver: 'codex-ui',
      purpose: 'Multi-step modal walkthrough',
      ttlMs: 60_000,
    }, { workspaceId: WORKSPACE_ID, operationId: null });
    capabilityResponses.set('session.lease.manage', leaseAcquireWrite);
    const statusDuringLease = await req('GET', '/api/agent/status', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });
    const deployKeyConflictAcquire = await req('POST', '/api/agent/lease', deployKey, {
      action: 'acquire',
      driver: 'deploy-bot',
    }, { workspaceId: WORKSPACE_ID, operationId: null });
    const deployKeyForceDenied = await req('POST', '/api/agent/lease', deployKey, {
      action: 'release',
      force: true,
    }, { workspaceId: WORKSPACE_ID, operationId: null });
    const currentWsBeforeBlockedWrite = await req('GET', '/api/agent/workspace', SESSION_TOKEN);
    const blockedStudioWorkspaceWrite = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
      workspace: currentWsBeforeBlockedWrite.json?.workspace,
      expectedHead: currentWsBeforeBlockedWrite.json?.workspaceHash,
      expectedSnapshotHash: currentWsBeforeBlockedWrite.json?.snapshotHash,
    });
    const allowedStudioWorkspaceDryRun = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
      workspace: currentWsBeforeBlockedWrite.json?.workspace,
      expectedHead: currentWsBeforeBlockedWrite.json?.workspaceHash,
      expectedSnapshotHash: currentWsBeforeBlockedWrite.json?.snapshotHash,
      dryRun: true,
    });
    const blockedDeployFsWrite = await req('POST', '/api/fs/write', deployKey, {
      path: 'lease_probe/blocked.txt',
      content: 'blocked',
    });
    const leaseProbeModId = 'lease_probe_mod';
    const leaseProbeModDir = path.join(safeWorkspace, leaseProbeModId);
    fs.mkdirSync(path.join(leaseProbeModDir, 'md'), { recursive: true });
    fs.writeFileSync(path.join(leaseProbeModDir, 'content.xml'), '<?xml version="1.0" encoding="utf-8"?><content id="lease_probe_mod" name="Lease Probe Mod" version="100" author="Forge QA" date="2026-11-25" save="0"/>');
    fs.writeFileSync(path.join(leaseProbeModDir, 'md', 'main.xml'), '<?xml version="1.0" encoding="utf-8"?><mdscript name="LeaseProbeMain"><cues><cue name="LeaseProbeCue"><conditions><event_game_loaded/></conditions><actions><set_value name="$ok" exact="1"/></actions></cue></cues></mdscript>');
    let allowedDryRunDeploy;
    let blockedApplyDeploy;
    try {
      allowedDryRunDeploy = await req('POST', '/api/agent/deploy-verify', deployKey, {
        path: leaseProbeModId,
        root: 'workspace',
        dryRun: true,
        detail: 'compact',
      });
      blockedApplyDeploy = await req('POST', '/api/agent/deploy-verify', deployKey, {
        path: leaseProbeModId,
        root: 'workspace',
        dryRun: false,
        detail: 'compact',
      });
    } finally {
      fs.rmSync(leaseProbeModDir, { recursive: true, force: true });
    }
    const forcedStudioWorkspaceDrycheck = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
      workspace: currentWsBeforeBlockedWrite.json?.workspace,
      expectedHead: currentWsBeforeBlockedWrite.json?.workspaceHash,
      expectedSnapshotHash: currentWsBeforeBlockedWrite.json?.snapshotHash,
    }, { headers: { 'x-forge-lease-force': '1' } });
    const studioForceRelease = await req('POST', '/api/agent/lease', SESSION_TOKEN, {
      action: 'release',
      force: true,
    }, { operationId: null });
    const leaseAfterForceRelease = await req('GET', '/api/agent/lease', readKey, undefined, { workspaceId: WORKSPACE_ID, operationId: null });

    ok('driver_session_lease_blocks_competing_mutations_and_supports_studio_owner_override',
      leaseReadIdle.status === 200 && leaseReadIdle.json?.driverLease?.held === false
        && readKeyDeniedManage.status === 403
        && leaseAcquireWrite.status === 200 && leaseAcquireWrite.json?.acquired === true
        && leaseAcquireWrite.json?.driverLease?.held === true
        && leaseAcquireWrite.json?.driverLease?.driver === 'codex-ui'
        && statusDuringLease.status === 200 && statusDuringLease.json?.driverLease?.held === true
        && statusDuringLease.json?.driverLease?.heldByCaller === false
        && deployKeyConflictAcquire.status === 409 && deployKeyConflictAcquire.json?.code === 'DRIVER_LEASE_HELD'
        && deployKeyForceDenied.status === 403 && deployKeyForceDenied.json?.code === 'DRIVER_LEASE_FORCE_STUDIO_ONLY'
        && blockedStudioWorkspaceWrite.status === 409 && blockedStudioWorkspaceWrite.json?.code === 'DRIVER_LEASE_HELD'
        && allowedStudioWorkspaceDryRun.status === 200
        && blockedDeployFsWrite.status === 409 && blockedDeployFsWrite.json?.code === 'DRIVER_LEASE_HELD'
        && allowedDryRunDeploy.json?.code !== 'DRIVER_LEASE_HELD'
        && blockedApplyDeploy.status === 409 && blockedApplyDeploy.json?.code === 'DRIVER_LEASE_HELD'
        && forcedStudioWorkspaceDrycheck.status === 200
        && studioForceRelease.status === 200 && studioForceRelease.json?.forced === true
        && leaseAfterForceRelease.status === 200 && leaseAfterForceRelease.json?.driverLease?.held === false,
      JSON.stringify({
        idle: leaseReadIdle.status,
        readDenied: readKeyDeniedManage.status,
        acquire: leaseAcquireWrite.status,
        statusHeld: statusDuringLease.json?.driverLease,
        conflict: deployKeyConflictAcquire.status,
        agentForce: deployKeyForceDenied.status,
        blockedWs: blockedStudioWorkspaceWrite.status,
        dryRunWs: allowedStudioWorkspaceDryRun.status,
        blockedFs: blockedDeployFsWrite.status,
        dryRunDeployCode: allowedDryRunDeploy.json?.code,
        blockedDeploy: blockedApplyDeploy.status,
        forcedStudioWs: forcedStudioWorkspaceDrycheck.status,
        forceRelease: studioForceRelease.status,
        afterRelease: leaseAfterForceRelease.json?.driverLease?.held,
      }));
  }

  // --- UI-P8B: shared SQLite WAL pattern library HTTP routes & RBAC ---
  {
    const statelessPatternOpts = { workspaceId: '', operationId: null };
    const patternSearchRes = await req('GET', '/api/agent/patterns', readKey, undefined, statelessPatternOpts);
    capabilityResponses.set('pattern.library.search', patternSearchRes);

    const patternReadDeniedRecord = await req('POST', '/api/agent/patterns/record', readKey, {
      id: 'pat_route_int_denied',
      domain: 'md',
      title: 'Read Scope Denied',
      intentSignature: 'md.denied',
      snippetBody: '<cue name="Denied"/>',
    }, statelessPatternOpts);
    const patternInvalidDomain = await req('GET', '/api/agent/patterns?domain=bogus', readKey, undefined, statelessPatternOpts);

    const patternRecordRes = await req('POST', '/api/agent/patterns/record', writeKey, {
      id: 'pat_route_int_kill',
      domain: 'md',
      title: 'Route Integration Scoped Kill Listener',
      intentSignature: 'md.group.kill_listener',
      snippetBody: '<cue name="RouteInt_Kill" namespace="this"><conditions><event_object_destroyed group="$Watched"/></conditions></cue>',
      antiPatternBody: 'old route-int polling',
      staticClean: true,
    }, statelessPatternOpts);
    capabilityResponses.set('pattern.library.record', patternRecordRes);

    const patternReceiptRes = await req('POST', '/api/agent/patterns/receipt', writeKey, {
      patternId: 'pat_route_int_kill',
      modId: 'x4_route_int',
      sourceHash: 'route_int_h1',
      staticClean: true,
      gameSessionId: 'gs_ri_1',
      debugLogClean: true,
      metrics: { pitfallCount: 0, pollingTimerCount: 0, runtimeCostMs: 0.1 },
    }, statelessPatternOpts);
    capabilityResponses.set('pattern.library.receipt', patternReceiptRes);

    const patternRevertRes = await req('POST', '/api/agent/patterns/revert', writeKey, {
      patternId: 'pat_route_int_kill',
      reason: 'route-integration rollback check',
    }, statelessPatternOpts);
    capabilityResponses.set('pattern.library.revert', patternRevertRes);

    const patternExportRes = await req('GET', '/api/agent/patterns/export', readKey, undefined, statelessPatternOpts);
    capabilityResponses.set('pattern.library.export', patternExportRes);

    const patternSyncRes = await req('POST', '/api/agent/patterns/sync', writeKey, patternExportRes.json, statelessPatternOpts);
    capabilityResponses.set('pattern.library.sync', patternSyncRes);

    ok('pattern_library_routes_enforce_rbac_lifecycle_and_sync',
      patternSearchRes.status === 200
        && patternSearchRes.json?.count === 9
        && patternReadDeniedRecord.status === 403
        && patternInvalidDomain.status === 400
        && patternRecordRes.status === 200
        && patternRecordRes.json?.pattern?.status === 'verified_static'
        && patternReceiptRes.status === 200
        && patternReceiptRes.json?.promotedTo === 'canonical'
        && Array.isArray(patternReceiptRes.json?.supersededPatternIds)
        && patternReceiptRes.json.supersededPatternIds.includes('kill_capture_group')
        && patternRevertRes.status === 200
        && Array.isArray(patternRevertRes.json?.restoredIncumbentIds)
        && patternRevertRes.json.restoredIncumbentIds.includes('kill_capture_group')
        && patternExportRes.status === 200
        && patternExportRes.json?.schemaVersion === 'x4forge.pattern-library.v1'
        && Array.isArray(patternExportRes.json?.patterns)
        && patternExportRes.json.patterns.length >= 10
        && patternSyncRes.status === 200
        && patternSyncRes.json?.mergedPatterns === 0
        && Number(patternSyncRes.json?.skippedPatterns) >= 10,
      JSON.stringify({
        search: patternSearchRes.status,
        count: patternSearchRes.json?.count,
        readDenied: patternReadDeniedRecord.status,
        badDomain: patternInvalidDomain.status,
        recordStatus: patternRecordRes.json?.pattern?.status,
        promotedTo: patternReceiptRes.json?.promotedTo,
        superseded: patternReceiptRes.json?.supersededPatternIds,
        restored: patternRevertRes.json?.restoredIncumbentIds,
        exportSchema: patternExportRes.json?.schemaVersion,
        exportCount: patternExportRes.json?.patterns?.length,
        syncMerged: patternSyncRes.json?.mergedPatterns,
        syncSkipped: patternSyncRes.json?.skippedPatterns,
      }));
  }

  const capabilityOutputReport = (capabilityContract?.capabilities || [])
    .map(capability => assertCapabilityOutput(capability.id, capabilityResponses.get(capability.id)));
  ok('all_canonical_capability_outputs_exercised',
    sameCapabilityIds(capabilityOutputReport.map(row => row.id), expectedCapabilityIds) && capabilityResponses.size === expectedCapabilityIds.length && capabilityOutputReport.every(row => row.statusAccepted === true && row.errors.length === 0),
    JSON.stringify(capabilityOutputReport));

  // --- #58 RAW ENGINE IDS IN PLAYER-VISIBLE TEXT (STATIC + RUNTIME) ---
  {
    const rawIdValidate = await req('POST', '/api/agent/project/validate', SESSION_TOKEN, {
      detail: 'full',
      project: {
        id: 'rawid_route_fixture',
        name: 'Raw ID Route Fixture',
        files: [
          { path: 'content.xml', content: '<content id="rawid_route_fixture" name="Raw ID Route Fixture" version="100" date="2026-11-23"/>' },
          { path: 'ui/negsign.lua', content: 'local function f(who, sess) return who .. " cannot sign for " .. (sess.fname or sess.fac) end\nreturn f\n' },
          { path: 'md/main.xml', content: '<mdscript name="Main"><cues><cue name="C"><conditions><event_game_loaded/></conditions><actions><write_to_logbook category="general" title="\'Paid\'" text="\'Paid by \' + $ship.owner.id"/></actions></cue></cues></mdscript>' },
        ],
      },
    });
    const rawIdFlat = Array.isArray(rawIdValidate.json?.flat) ? rawIdValidate.json.flat : [];
    ok('project_validate_flags_raw_engine_id_in_lua_and_md_player_text',
      rawIdValidate.status === 200
        && rawIdFlat.some(d => d.code === 'lua.raw_engine_id_in_player_text' && d.severity === 'warning' && d.filePath === 'ui/negsign.lua')
        && rawIdFlat.some(d => d.code === 'md_pitfall.raw_engine_id_in_player_text' && d.severity === 'warning' && d.filePath === 'md/main.xml'),
      JSON.stringify({ status: rawIdValidate.status, codes: rawIdFlat.map(d => d.code) }));

    const rawIdDiagnose = await req('POST', '/api/agent/log-diagnose', SESSION_TOKEN, {
      modId: 'x4_ai_influence',
      tail: '[=ERROR=] 42.0 [AICHAT][NEG] Viv Otani cannot sign for routefixture while delivering 200 routeware\n',
    });
    const rawIdLeaks = Array.isArray(rawIdDiagnose.json?.rawEngineIdLeaks) ? rawIdDiagnose.json.rawEngineIdLeaks : [];
    ok('log_diagnose_flags_raw_canonical_engine_ids_in_prose',
      rawIdDiagnose.status === 200
        && rawIdDiagnose.json?.diagnosis?.hypotheses?.some(h => h.code === 'raw_engine_id_in_player_text') === true
        && rawIdLeaks.some(l => l.id === 'routefixture' && l.domain === 'faction')
        && rawIdLeaks.some(l => l.id === 'routeware' && l.domain === 'ware'),
      JSON.stringify({ status: rawIdDiagnose.status, hypotheses: rawIdDiagnose.json?.diagnosis?.hypotheses, leaks: rawIdLeaks }));
  }

  // --- #137 STAGE-ATTRIBUTED WORKSPACE REPLACEMENT TELEMETRY & REPLAY ---
  {
    const expectedTimingKeys = [
      'adapterPrepareMs',
      'diagnosticsMs',
      'mayMutateMs',
      'mutateMs',
      'policyAndCandidateMs',
      'postconditionMs',
      'queueWaitMs',
      'receiptCommitMs',
      'receiptPrepareMs',
      'recoveryPrepareMs',
      'registryPersistMs',
      'replayLookupMs',
      'responseBuildMs',
      'totalMs',
    ];
    const validStageTimings = (timings) => Boolean(
      timings
      && typeof timings === 'object'
      && Object.keys(timings).sort().join(',') === expectedTimingKeys.join(',')
      && expectedTimingKeys.every(key => typeof timings[key] === 'number' && Number.isFinite(timings[key]) && timings[key] >= 0),
    );

    const welcomeWs = {
      name: 'Welcome_137_Fixture',
      version: '1.0.0',
      author: 'Forge QA',
      description: 'Welcome baseline for #137 stage attribution',
      nodes: [{
        id: 'cue_welcome_137',
        type: 'cue',
        label: 'Welcome Cue',
        xmlTag: 'cue',
        x: 80,
        y: 80,
        properties: { name: 'WelcomeCue137', namespace: 'this', instantiate: 'false' },
      }],
      links: [],
      uiWidgets: [],
      uiTheme: { backgroundColor: '#000000', borderColor: '#ffffff', accentColor: '#00ffff', opacity: 1, showIcons: true },
    };
    const created137 = await req('POST', '/api/agent/workspaces', SESSION_TOKEN, {
      workspace: welcomeWs,
      name: 'Welcome_137_Fixture',
      clientId: CLIENT_ID,
    });
    const ws137Id = created137.json?.workspaceId;
    const before137 = await req('GET', '/api/agent/workspace', SESSION_TOKEN, undefined, { workspaceId: ws137Id, operationId: null });
    const b116ResumeWorkspace = {
      ...before137.json?.workspace,
      name: 'B116_Resume_Adoption',
      description: 'Guarded replacement target for #137 stage attribution and timeout replay',
      nodes: [
        ...(before137.json?.workspace?.nodes || []),
        {
          id: 'action_reward_137',
          type: 'action',
          label: 'Reward Notice',
          xmlTag: 'show_help',
          x: 340,
          y: 80,
          properties: { text: "'B116 Resume Adoption'", duration: 2 },
        },
      ],
      links: [{
        id: 'link_welcome_reward_137',
        sourceNodeId: 'cue_welcome_137',
        sourcePortId: 'out_act',
        targetNodeId: 'action_reward_137',
        targetPortId: 'in_act',
      }],
    };
    const op137 = `forge_op_137_b116_${process.pid}_${Date.now().toString(36)}`;
    const replace137 = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
      workspace: b116ResumeWorkspace,
      expectedHead: before137.json?.workspaceHash,
      expectedSnapshotHash: before137.json?.snapshotHash,
    }, { workspaceId: ws137Id, operationId: op137 });
    const headerTimings137 = (() => {
      try { return JSON.parse(replace137.headers?.['x-forge-workspace-stage-timings'] || 'null'); } catch { return null; }
    })();
    const after137 = await req('GET', '/api/agent/workspace', SESSION_TOKEN, undefined, { workspaceId: ws137Id, operationId: null });
    const history137 = await req('GET', '/api/agent/history?kind=workspace&limit=5', SESSION_TOKEN, undefined, { workspaceId: ws137Id, operationId: null });
    const ledgerRow137 = Array.isArray(history137.json?.rows)
      ? history137.json.rows.find(row => row.receiptId === replace137.json?.receipt?.id)
      : null;

    ok('workspace_replace_records_complete_stage_timings_header_and_ledger',
      created137.status === 201
        && replace137.status === 200
        && replace137.json?.success === true
        && replace137.json?.applied === true
        && replace137.json?.replayed !== true
        && replace137.json?.workspaceHash === after137.json?.workspaceHash
        && replace137.json?.snapshotHash === after137.json?.snapshotHash
        && replace137.json?.recovery?.id === replace137.json?.receipt?.id
        && validStageTimings(replace137.json?.stageTimingsMs)
        && JSON.stringify(headerTimings137) === JSON.stringify(replace137.json?.stageTimingsMs)
        && JSON.stringify(ledgerRow137?.stageTimingsMs) === JSON.stringify(replace137.json?.stageTimingsMs)
        && replace137.json.stageTimingsMs.totalMs >= replace137.json.stageTimingsMs.mutateMs,
      JSON.stringify({
        status: replace137.status,
        stageTimingsMs: replace137.json?.stageTimingsMs,
        headerMatch: JSON.stringify(headerTimings137) === JSON.stringify(replace137.json?.stageTimingsMs),
        ledgerMatch: JSON.stringify(ledgerRow137?.stageTimingsMs) === JSON.stringify(replace137.json?.stageTimingsMs),
      }));

    const replay137 = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
      workspace: b116ResumeWorkspace,
      expectedHead: before137.json?.workspaceHash,
      expectedSnapshotHash: before137.json?.snapshotHash,
    }, { workspaceId: ws137Id, operationId: op137 });
    const afterReplay137 = await req('GET', '/api/agent/workspace', SESSION_TOKEN, undefined, { workspaceId: ws137Id, operationId: null });

    ok('workspace_replace_timeout_replay_reuses_receipt_with_zero_mutation_stage_time',
      replay137.status === 200
        && replay137.json?.success === true
        && replay137.json?.replayed === true
        && replay137.json?.applied === false
        && replay137.json?.version === replace137.json?.version
        && afterReplay137.json?.version === replace137.json?.version
        && replay137.json?.workspaceHash === replace137.json?.workspaceHash
        && replay137.json?.snapshotHash === replace137.json?.snapshotHash
        && JSON.stringify(replay137.json?.receipt) === JSON.stringify(replace137.json?.receipt)
        && replay137.json?.recovery?.id === replace137.json?.receipt?.id
        && validStageTimings(replay137.json?.stageTimingsMs)
        && replay137.json.stageTimingsMs.mutateMs === 0
        && replay137.json.stageTimingsMs.diagnosticsMs === 0
        && replay137.json.stageTimingsMs.registryPersistMs === 0
        && replay137.json.stageTimingsMs.recoveryPrepareMs === 0,
      JSON.stringify({
        status: replay137.status,
        replayed: replay137.json?.replayed,
        applied: replay137.json?.applied,
        stageTimingsMs: replay137.json?.stageTimingsMs,
      }));

    const conflict137 = await req('POST', '/api/agent/workspace', SESSION_TOKEN, {
      workspace: { ...b116ResumeWorkspace, description: 'Changed payload under identical caller operation ID' },
      expectedHead: before137.json?.workspaceHash,
      expectedSnapshotHash: before137.json?.snapshotHash,
    }, { workspaceId: ws137Id, operationId: op137 });
    const afterConflict137 = await req('GET', '/api/agent/workspace', SESSION_TOKEN, undefined, { workspaceId: ws137Id, operationId: null });

    ok('workspace_replace_same_operation_changed_payload_refuses_409_with_stage_timings',
      conflict137.status === 409
        && conflict137.json?.code === 'ACTION_RECEIPT_DUPLICATE_CONFLICT'
        && validStageTimings(conflict137.json?.stageTimingsMs)
        && conflict137.json.stageTimingsMs.mutateMs === 0
        && afterConflict137.json?.version === replace137.json?.version
        && afterConflict137.json?.workspaceHash === replace137.json?.workspaceHash
        && afterConflict137.json?.snapshotHash === replace137.json?.snapshotHash,
      JSON.stringify({
        status: conflict137.status,
        code: conflict137.json?.code,
        stageTimingsMs: conflict137.json?.stageTimingsMs,
      }));
  }

  // --- PRODUCTION SURFACE ---------------------------------------------------------------------
  // The API-honesty guard shipped GREEN on every dev assertion and was BROKEN in production: the
  // SPA catch-all `app.get("*")` is a ROUTE layer that matches everything, and it only exists in
  // the production branch (dev uses `app.use(vite.middlewares)`, which has no `.route`). Dev-only
  // coverage is how a false "done" reaches a user, so the prod bundle is now probed for real.
  const distServer = path.join(process.cwd(), 'dist', 'server.cjs');
  if (!fs.existsSync(distServer)) {
    ok('production_surface_probed', false, 'required build completed without dist/server.cjs. NOT silently skipped.');
  } else {
    const defaultClosedPort = await findFreePort();
    const defaultClosedToken = `${SESSION_TOKEN}-default-closed`;
    const defaultClosedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !['NODE_ENV', 'FORGE_ALLOW_RUN_COMMAND'].includes(key.toUpperCase())));
    const defaultClosedChild = launchRouteServer(defaultClosedPort, [distServer], {
      cwd: process.cwd(), shell: false, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...defaultClosedEnv, PORT: String(defaultClosedPort), API_ONLY: 'true', STUDIO_API_TOKEN: defaultClosedToken,
             X4_STATE_DIR: path.join(tmp, 'state-default-closed'), X4_DATA_DIR: path.join(tmp, 'data-default-closed'),
             X4_SOURCE_COORDINATION_DIR: path.join(tmp, 'coordination-default-closed'),
             X4_CONFIG_DIR: path.join(tmp, 'config-default-closed'), X4_REFERENCE_ROOT: referenceRoot,
             X4FORGE_DISCOVERY_DIR: path.join(tmp, 'discovery-default-closed') },
    });
    try {
      const defaultClosedUp = await awaitOwnedRouteListener(defaultClosedChild, 30_000);
      let defaultClosedEvidence = null;
      if (defaultClosedUp) {
        const base = `http://127.0.0.1:${defaultClosedPort}`;
        const headers = { Authorization: `Bearer ${defaultClosedToken}` };
        const responses = [
          await fetch(`${base}/api/run_command`, { headers }),
          await fetch(`${base}/api/run_command/job`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{}' }),
          await fetch(`${base}/api/run_command/job/not-present`, { headers }),
        ];
        defaultClosedEvidence = await Promise.all(responses.map(async response => ({ status: response.status, body: await response.json() })));
      }
      ok('packaged_server_without_node_env_or_opt_in_has_no_run_command_routes',
        defaultClosedUp && defaultClosedEvidence?.every(item => item.status === 404 && item.body?.code === 'UNKNOWN_ENDPOINT'),
        JSON.stringify({ serverUp: defaultClosedUp, responses: defaultClosedEvidence }));
    } finally {
      await retireOwnedRouteServer(defaultClosedChild);
    }

    const prodPort = await findFreePort();
    const prodToken = SESSION_TOKEN + '-prod';
    const prodChild = launchRouteServer(prodPort, [distServer], {
      cwd: process.cwd(), shell: false, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PORT: String(prodPort), NODE_ENV: 'production', FORGE_ALLOW_RUN_COMMAND: '', STUDIO_API_TOKEN: prodToken,
             X4_STATE_DIR: stateDir, X4_DATA_DIR: dataDir, X4_CONFIG_DIR: configDir, X4_REFERENCE_ROOT: referenceRoot,
             X4_SOURCE_COORDINATION_DIR: path.join(stateDir, 'source-coordination'),
             X4FORGE_DISCOVERY_DIR: path.join(tmp, 'discovery-prod') },
    });
    try {
      const prodUp = await awaitOwnedRouteListener(prodChild, 30_000);
      ok('production_bundle_came_up', prodUp);
      if (prodUp) {
        const base = `http://127.0.0.1:${prodPort}`;
        const h = { Authorization: `Bearer ${prodToken}` };
        const wrong = await fetch(`${base}/api/agent/deploy-verify`, { headers: h });
        ok('prod_wrong_verb_is_405_not_spa_html', wrong.status === 405 && wrong.headers.get('allow') === 'POST', `status=${wrong.status} allow=${wrong.headers.get('allow')}`);
        const unknown = await fetch(`${base}/api/agent/definitely-not-a-route`, { headers: h });
        const unknownBody = await unknown.text();
        ok('prod_unknown_route_is_json_404', unknown.status === 404 && !unknownBody.includes('<!doctype'), `status=${unknown.status}`);
        const disabledSyncCommand = await fetch(`${base}/api/run_command?cmd=echo+must-not-run`, { headers: h });
        const disabledAsyncCommand = await fetch(`${base}/api/run_command/job`, {
          method: 'POST', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({}),
        });
        const disabledJobRead = await fetch(`${base}/api/run_command/job/not-present`, { headers: h });
        ok('prod_run_command_routes_absent_without_explicit_opt_in',
          disabledSyncCommand.status === 404 && disabledAsyncCommand.status === 404 && disabledJobRead.status === 404,
          JSON.stringify({ sync: disabledSyncCommand.status, start: disabledAsyncCommand.status, read: disabledJobRead.status }));
        const shell = await fetch(`${base}/`);
        const shellBody = await shell.text();
        ok('prod_app_shell_still_loads', shell.status === 200 && shellBody.includes('<!doctype'), `status=${shell.status}`);
      }
    } finally {
      await retireOwnedRouteServer(prodChild);
    }
    const optInPort = await findFreePort();
    const optInToken = `${prodToken}-opt-in`;
    const optInChild = launchRouteServer(optInPort, [distServer], {
      cwd: process.cwd(), shell: false, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PORT: String(optInPort), NODE_ENV: 'production', FORGE_ALLOW_RUN_COMMAND: 'true', STUDIO_API_TOKEN: optInToken,
             X4_STATE_DIR: path.join(tmp, 'state-prod-opt-in'), X4_DATA_DIR: path.join(tmp, 'data-prod-opt-in'),
             X4_SOURCE_COORDINATION_DIR: path.join(tmp, 'coordination-prod-opt-in'),
             X4_CONFIG_DIR: path.join(tmp, 'config-prod-opt-in'), X4_REFERENCE_ROOT: referenceRoot,
             X4FORGE_DISCOVERY_DIR: path.join(tmp, 'discovery-prod-opt-in') },
    });
    try {
      const optInUp = await awaitOwnedRouteListener(optInChild, 30_000);
      const optInResponse = optInUp
        ? await fetch(`http://127.0.0.1:${optInPort}/api/run_command/job`, {
          method: 'POST', headers: { Authorization: `Bearer ${optInToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({}),
        })
        : null;
      ok('prod_run_command_routes_register_only_with_explicit_opt_in', optInResponse?.status === 400,
        JSON.stringify({ serverUp: optInUp, status: optInResponse?.status }));
    } finally {
      await retireOwnedRouteServer(optInChild);
    }
  }
}

try {
  await main();
} catch (e) {
  ok('harness_ran_without_throwing', false, String(e));
} finally {
  const retired = await Promise.allSettled([...routeOwners].map(retireOwnedRouteServer));
  if (retired.some(result => result.status === 'rejected')) {
    ok('owned_route_server_cleanup', false, 'Owned process exit or port retirement could not be verified.');
  }
  if (routeOwners.size === 0) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

const passed = checks.filter((c) => c.pass).length;
console.log(`\n[route-integration] ${passed}/${checks.length} ${passed === checks.length ? 'PASS' : 'FAIL'}`);
await new Promise(resolve => setTimeout(resolve, 75));
process.exit(passed === checks.length && checks.length > 0 ? 0 : 1);
