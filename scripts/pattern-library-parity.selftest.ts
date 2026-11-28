/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * UI-P8B Parity Oracle:
 *  1. Direct Node SQLite WAL PatternStore lifecycle + negative/rollback checks
 *  2. Live isolated Node `server.ts` HTTP auth/RBAC + live `x4forge-mcp.cjs` stdio MCP verification
 *  3. Live concurrent Rust (`x4forge serve`) <-> Node (`server.ts`) shared WAL `forge-serve.db` parity
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PatternStore, PatternStoreError } from '../src/server/patternStore';
import { PATTERN_SNAPSHOT_SCHEMA, type PatternSnapshotV1 } from '../src/lib/patternLibrary';
import { resolveRustX4ForgeBin } from '../src/server/rustAccelerator';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function physicalTmpRoot(): string {
  const base = fs.realpathSync.native(os.tmpdir());
  return fs.mkdtempSync(path.join(base, 'x4-pattern-parity-'));
}

async function findFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      probe.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function httpJson(
  baseUrl: string,
  method: string,
  urlPath: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

async function stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    await new Promise((r) => setTimeout(r, 150));
    return;
  }
  const closeWait = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
  });
  child.kill();
  await Promise.race([
    closeWait,
    new Promise<void>((resolve) => setTimeout(resolve, 4000)),
  ]);
  await new Promise((r) => setTimeout(r, 200));
}

async function startNodeServer(opts: {
  rootTmp: string;
  dbPath: string;
  token: string;
}): Promise<{ baseUrl: string; stop: () => Promise<void> }> {
  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const stateDir = path.join(opts.rootTmp, 'node-state');
  const dataDir = path.join(opts.rootTmp, 'node-data');
  const coordDir = path.join(opts.rootTmp, 'node-coord');
  const configDir = path.join(opts.rootTmp, 'node-config');
  const discDir = path.join(opts.rootTmp, 'node-disc');
  for (const dir of [stateDir, dataDir, coordDir, configDir, discDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    API_ONLY: 'true',
    NODE_ENV: 'development',
    DISABLE_HMR: 'true',
    STUDIO_API_TOKEN: opts.token,
    X4_STATE_DIR: stateDir,
    X4_DATA_DIR: dataDir,
    X4_SOURCE_COORDINATION_DIR: coordDir,
    X4_CONFIG_DIR: configDir,
    X4FORGE_DISCOVERY_DIR: discDir,
    X4_PATTERN_DB_PATH: opts.dbPath,
  };
  delete env.X4_REFERENCE_ROOT;

  const child = spawn(process.execPath, ['--import', 'tsx', path.join(REPO_ROOT, 'server.ts')], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const logs: string[] = [];
  let bound = false;
  const bindBanner = `X4 Forge Dev Server running on http://127.0.0.1:${port}`;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (c: string) => {
    logs.push(c);
    if (!bound && logs.join('').includes(bindBanner)) {
      bound = true;
    }
  });
  child.stderr.on('data', (c: string) => logs.push(c));

  const deadline = Date.now() + 25_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Node server exited early (${child.exitCode}): ${logs.join('')}`);
    }
    if (bound) {
      try {
        const res = await fetch(`${baseUrl}/`);
        if (res.status === 200) {
          ready = true;
          break;
        }
      } catch {
        // still binding
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!ready) {
    await stopChild(child);
    throw new Error(`Timed out waiting for Node server at ${baseUrl}: ${logs.join('')}`);
  }

  return {
    baseUrl,
    stop: async () => stopChild(child),
  };
}

async function startRustServe(opts: {
  bin: string;
  dataDir: string;
  discDir: string;
}): Promise<{ baseUrl: string; studioToken: string; stop: () => Promise<void> }> {
  fs.mkdirSync(opts.dataDir, { recursive: true });
  fs.mkdirSync(opts.discDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    X4FORGE_DISCOVERY_DIR: opts.discDir,
  };
  delete env.STUDIO_API_TOKEN;
  delete env.X4_REFERENCE_ROOT;

  const child = spawn(
    opts.bin,
    ['serve', '--port', '0', '--ready-json', '--data-dir', opts.dataDir],
    {
      cwd: REPO_ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  const stderrChunks: string[] = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c: string) => stderrChunks.push(c));

  const ready = await new Promise<{ ready: boolean; url: string; port: number }>((resolve, reject) => {
    let stdoutBuf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error(`Timed out waiting for x4forge serve ready JSON; stderr=${stderrChunks.join('')}`));
      }
    }, 15_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk;
      const idx = stdoutBuf.indexOf('\n');
      if (idx >= 0 && !settled) {
        const line = stdoutBuf.slice(0, idx).trim();
        if (line.startsWith('{')) {
          try {
            const parsed = JSON.parse(line) as { ready: boolean; url: string; port: number };
            if (parsed.ready) {
              settled = true;
              clearTimeout(timer);
              resolve(parsed);
            }
          } catch {
            // ignore non-json banner
          }
        }
      }
    });
    child.once('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`x4forge serve exited before ready (${code}): ${stderrChunks.join('')}`));
      }
    });
  });

  const tokenPath = path.join(opts.dataDir, '.studio-api-token');
  const studioToken = fs.readFileSync(tokenPath, 'utf8').trim();
  return {
    baseUrl: ready.url,
    studioToken,
    stop: async () => stopChild(child),
  };
}

class NodeMcpClient {
  private child: ChildProcessWithoutNullStreams;
  private buf = '';
  private nextId = 1;
  private pending = new Map<number | string, { resolve: (val: any) => void; reject: (err: Error) => void }>();

  constructor(baseUrl: string, key: string, workspaceId: string) {
    this.child = spawn(process.execPath, [path.join(REPO_ROOT, 'vscode-extension', 'mcp', 'x4forge-mcp.cjs')], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        X4FORGE_URL: baseUrl,
        X4FORGE_KEY: key,
        X4FORGE_WORKSPACE_ID: workspaceId,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.buf += chunk;
      let idx: number;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).replace(/\r$/, '').trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: number | string };
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          entry.resolve(msg);
        }
      }
    });
  }

  async request(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    await stopChild(this.child);
  }
}

async function runDirectStoreTests(tmp: string): Promise<void> {
  const dbPath = path.join(tmp, 'direct', 'forge.db');
  const store = new PatternStore(dbPath);
  const req = createRequire(import.meta.url);
  const BetterSqlite3 = req('better-sqlite3') as any;

  try {
    const rawDb = new BetterSqlite3(dbPath, { readonly: true });
    try {
      const journalMode = String(rawDb.pragma('journal_mode', { simple: true })).toLowerCase();
      const fk = Number(rawDb.pragma('foreign_keys', { simple: true }));
      assert.equal(journalMode, 'wal', 'PatternStore must activate SQLite WAL mode');
      assert.equal(fk, 1, 'PatternStore must activate SQLite foreign_keys = ON');
    } finally {
      rawDb.close();
    }

    const seeded = store.searchPatterns();
    assert.equal(seeded.count, 9, 'PatternStore must seed 9 canonical builtin patterns (4 MD + 5 Lua)');
    assert.equal(seeded.patterns.filter((p) => p.domain === 'md').length, 4);
    assert.equal(seeded.patterns.filter((p) => p.domain === 'lua').length, 5);

    // Negative: editing immutable builtin canonical pattern must throw 409
    assert.throws(
      () => store.recordPatternCandidate({
        id: 'kill_capture_group',
        domain: 'md',
        title: 'Tamper',
        intentSignature: 'md.group.kill_listener',
        snippetBody: '<cue name="Tamper"/>',
      }, 'tester'),
      (err: unknown) => err instanceof PatternStoreError && err.status === 409 && err.code === 'PATTERN_IMMUTABLE',
    );

    // Negative: reverting never-promoted pattern throws 409
    assert.throws(
      () => store.revertPatternPromotion('kill_capture_group', 'tester', 'nope'),
      (err: unknown) => err instanceof PatternStoreError && err.status === 409 && err.code === 'PATTERN_REVERT_UNAVAILABLE',
    );

    // Portability block on candidate keeps status draft even if staticClean=true
    const unsafe = store.recordPatternCandidate({
      id: 'pat_direct_unsafe',
      domain: 'md',
      title: 'Unsafe Global Path',
      intentSignature: 'md.group.kill_listener',
      snippetBody: '<debug_text text="$AiLive_temp C:\\\\Users\\\\Moshi\\\\secret.xml"/>',
      staticClean: true,
      modId: 'AiLive',
    }, 'tester');
    assert.equal(unsafe.portability.portable, false);
    assert.equal(unsafe.pattern.status, 'draft');

    // Clean candidate -> verified_static -> metric tie stays proven_in_game -> strict win supersedes -> revert restores
    const clean = store.recordPatternCandidate({
      id: 'pat_direct_clean',
      domain: 'md',
      title: 'Scoped Clean Listener',
      intentSignature: 'md.group.kill_listener',
      snippetBody: '<cue name="Scoped_Kill" namespace="this"><conditions><event_object_destroyed group="$Watched"/></conditions></cue>',
      antiPatternBody: 'old polling kill',
      staticClean: true,
    }, 'tester');
    assert.equal(clean.portability.portable, true);
    assert.equal(clean.pattern.status, 'verified_static');

    const badMetric = store.recordPatternReceipt({
      patternId: 'pat_direct_clean',
      modId: 'x4_test',
      sourceHash: 'hash_1',
      staticClean: true,
      gameSessionId: 'gs_1',
      debugLogClean: true,
      metrics: { pitfallCount: 1, pollingTimerCount: 0, runtimeCostMs: 0.4 },
    }, 'tester');
    assert.equal(badMetric.promotedTo, 'proven_in_game');
    assert.equal(badMetric.supersededPatternIds.length, 0);

    const strictWin = store.recordPatternReceipt({
      patternId: 'pat_direct_clean',
      modId: 'x4_test',
      sourceHash: 'hash_2',
      staticClean: true,
      gameSessionId: 'gs_2',
      debugLogClean: true,
      metrics: { pitfallCount: 0, pollingTimerCount: 0, runtimeCostMs: 0.2 },
    }, 'tester');
    assert.equal(strictWin.promotedTo, 'canonical');
    assert.deepEqual(strictWin.supersededPatternIds, ['kill_capture_group']);

    const supCheck = store.searchPatterns({ id: 'kill_capture_group' });
    assert.equal(supCheck.pattern?.status, 'superseded');
    assert.equal(supCheck.pattern?.supersededBy, 'pat_direct_clean');

    const reverted = store.revertPatternPromotion('pat_direct_clean', 'tester', 'rollback test');
    assert.equal(reverted.pattern.status, 'proven_in_game');
    assert.deepEqual(reverted.restoredIncumbentIds, ['kill_capture_group']);
    assert.equal(store.searchPatterns({ id: 'kill_capture_group' }).pattern?.status, 'canonical');

    // Export + idempotent sync + corrupt rollback
    const snap: PatternSnapshotV1 = store.exportPatternsSnapshot();
    assert.equal(snap.schemaVersion, PATTERN_SNAPSHOT_SCHEMA);
    const idempotent = store.importPatternsSnapshot(snap, 'tester');
    assert.equal(idempotent.mergedPatterns, 0);
    assert.equal(idempotent.skippedPatterns, snap.patterns.length);

    const corrupt = {
      ...snap,
      patterns: [
        ...snap.patterns,
        {
          id: 'pat_should_rollback',
          domain: 'md',
          title: 'Rollback Test',
          intentSignature: 'md.rollback',
          status: 'draft',
          version: 1,
          supersededBy: 'nonexistent_target_id',
          snippetBody: '<cue name="Rollback"/>',
          antiPatternBody: '',
          rationale: '',
          provenance: {},
          createdBy: 'sync',
          updatedAt: '2026-11-28T00:00:00Z',
        },
      ],
    };
    assert.throws(
      () => store.importPatternsSnapshot(corrupt, 'tester'),
      (err: unknown) => err instanceof PatternStoreError && err.status === 400,
    );
    assert.throws(
      () => store.searchPatterns({ id: 'pat_should_rollback' }),
      (err: unknown) => err instanceof PatternStoreError && err.status === 404,
    );
  } finally {
    store.close();
  }
}

async function runLiveCrossRuntimeParityTests(tmp: string): Promise<void> {
  const rustBin = resolveRustX4ForgeBin();
  assert.ok(rustBin, 'Built x4forge binary not found; run `npm run build:rust` first.');
  const rustDataDir = path.join(tmp, 'shared-rust-data');
  const rustDiscDir = path.join(tmp, 'shared-rust-disc');
  const sharedDbPath = path.join(rustDataDir, 'forge-serve.db');
  const nodeToken = `parity-studio-token-${process.pid}`;

  let activeRustSrv: Awaited<ReturnType<typeof startRustServe>> | null = null;
  let activeNodeSrv: Awaited<ReturnType<typeof startNodeServer>> | null = null;

  try {
    const rustSrv = await startRustServe({ bin: rustBin, dataDir: rustDataDir, discDir: rustDiscDir });
    activeRustSrv = rustSrv;
    const nodeSrv = await startNodeServer({ rootTmp: tmp, dbPath: sharedDbPath, token: nodeToken });
    activeNodeSrv = nodeSrv;

    const studioClientId = 'client_pattern_parity_01';
    const rustAuth = { Authorization: `Bearer ${rustSrv.studioToken}` };
    const nodeAuth = { Authorization: `Bearer ${nodeToken}`, 'x-client-id': studioClientId };

    // 1. Both servers share all 9 seeds on forge-serve.db without clobbering schema_version='2'
    assert.equal((await httpJson(nodeSrv.baseUrl, 'GET', '/api/agent/patterns')).status, 401);
    const nodeList = await httpJson(nodeSrv.baseUrl, 'GET', '/api/agent/patterns', nodeAuth);
    assert.equal(nodeList.status, 200);
    assert.equal(nodeList.json.count, 9);

    const rustList = await httpJson(rustSrv.baseUrl, 'GET', '/api/agent/patterns', rustAuth);
    assert.equal(rustList.status, 200);
    assert.equal(rustList.json.count, 9, 'Rust serve shares all 9 Node+Rust builtin seeds on the same WAL file');

    // 2. Bootstrap default Node workspace and mint scoped read & write keys
    const bootWs = await httpJson(nodeSrv.baseUrl, 'POST', '/api/agent/workspaces/bootstrap', nodeAuth, {
      clientId: studioClientId,
    });
    assert.equal(bootWs.status, 200);
    const workspaceId = String(bootWs.json.workspaceId);

    const readKeyRes = await httpJson(nodeSrv.baseUrl, 'POST', '/api/agent/keys', nodeAuth, {
      label: 'pattern-reader',
      scope: 'read',
      ttl: '1h',
      workspaceId,
    });
    assert.equal(readKeyRes.status, 200);
    const readAuth = { Authorization: `Bearer ${readKeyRes.json.token}` };

    const writeKeyRes = await httpJson(nodeSrv.baseUrl, 'POST', '/api/agent/keys', nodeAuth, {
      label: 'pattern-writer',
      scope: 'write',
      ttl: '1h',
      workspaceId,
    });
    assert.equal(writeKeyRes.status, 200);
    const writeAuth = { Authorization: `Bearer ${writeKeyRes.json.token}` };

    // Negative RBAC & validation on live server.ts
    assert.equal((await httpJson(nodeSrv.baseUrl, 'GET', '/api/agent/patterns', readAuth)).status, 200);
    assert.equal(
      (await httpJson(nodeSrv.baseUrl, 'POST', '/api/agent/patterns/record', readAuth, {
        id: 'pat_denied',
        domain: 'md',
        title: 'Denied',
        intentSignature: 'md.denied',
        snippetBody: '<cue name="Denied"/>',
      })).status,
      403,
    );
    assert.equal(
      (await httpJson(nodeSrv.baseUrl, 'GET', '/api/agent/patterns?domain=bogus', writeAuth)).status,
      400,
    );
    assert.equal(
      (await httpJson(nodeSrv.baseUrl, 'POST', '/api/agent/patterns/sync', writeAuth, {
        schemaVersion: 'wrong.v0',
        patterns: [],
      })).status,
      400,
    );

    // 3. Write candidate + promote to canonical (superseding kill_capture_group) via Node -> Verify via Rust!
    const recRes = await httpJson(nodeSrv.baseUrl, 'POST', '/api/agent/patterns/record', writeAuth, {
      id: 'pat_cross_runtime',
      domain: 'md',
      title: 'Cross Runtime Canonical Candidate',
      intentSignature: 'md.group.kill_listener',
      snippetBody: '<cue name="Cross_Runtime_Kill" namespace="this"><conditions><event_object_destroyed group="$Watched"/></conditions></cue>',
      antiPatternBody: 'old cross polling',
      staticClean: true,
    });
    assert.equal(recRes.status, 200);
    assert.equal(recRes.json.pattern.status, 'verified_static');

    const promRes = await httpJson(nodeSrv.baseUrl, 'POST', '/api/agent/patterns/receipt', writeAuth, {
      patternId: 'pat_cross_runtime',
      modId: 'x4_parity_mod',
      sourceHash: 'hash_cross_1',
      staticClean: true,
      gameSessionId: 'gs_cross_1',
      debugLogClean: true,
      metrics: { pitfallCount: 0, pollingTimerCount: 0, runtimeCostMs: 0.1 },
    });
    assert.equal(promRes.status, 200);
    assert.equal(promRes.json.promotedTo, 'canonical');
    assert.deepEqual(promRes.json.supersededPatternIds, ['kill_capture_group']);

    const rustCross = await httpJson(rustSrv.baseUrl, 'GET', '/api/agent/patterns?id=pat_cross_runtime', rustAuth);
    const rustSup = await httpJson(rustSrv.baseUrl, 'GET', '/api/agent/patterns?id=kill_capture_group', rustAuth);
    assert.equal(rustCross.status, 200);
    assert.equal(rustCross.json.pattern.status, 'canonical');
    assert.equal(rustCross.json.revisions.length, 2);
    assert.equal(rustCross.json.receipts.length, 1);
    assert.equal(rustCross.json.metrics.length, 1);
    assert.equal(rustSup.json.pattern.status, 'superseded');
    assert.equal(rustSup.json.pattern.supersededBy, 'pat_cross_runtime');

    // 4. Revert & Sync via Rust -> Immediately verify via Node HTTP & Export!
    const rustRev = await httpJson(rustSrv.baseUrl, 'POST', '/api/agent/patterns/revert', rustAuth, {
      patternId: 'pat_cross_runtime',
      reason: 'rust rollback check',
    });
    assert.equal(rustRev.status, 200);
    assert.equal(rustRev.json.pattern.status, 'verified_static');
    assert.deepEqual(rustRev.json.restoredIncumbentIds, ['kill_capture_group']);

    const nodeAfterRustRevert = await httpJson(nodeSrv.baseUrl, 'GET', '/api/agent/patterns?id=pat_cross_runtime', readAuth);
    const nodeIncAfterRustRevert = await httpJson(nodeSrv.baseUrl, 'GET', '/api/agent/patterns?id=kill_capture_group', readAuth);
    assert.equal(nodeAfterRustRevert.json.pattern.status, 'verified_static');
    assert.equal(nodeIncAfterRustRevert.json.pattern.status, 'canonical');

    const rustSyncRes = await httpJson(rustSrv.baseUrl, 'POST', '/api/agent/patterns/sync', rustAuth, {
      schemaVersion: PATTERN_SNAPSHOT_SCHEMA,
      exportedAt: '2026-11-28T17:00:00Z',
      patterns: [
        {
          id: 'pat_rust_synced',
          domain: 'aiscript',
          title: 'Rust Synced Pattern',
          intentSignature: 'ai.synced.idle',
          status: 'proven_in_game',
          version: 1,
          supersededBy: null,
          snippetBody: '<attention min="visible"><actions><wait exact="10s"/></actions></attention>',
          antiPatternBody: '',
          rationale: 'Synced via Rust WAL',
          provenance: { source: 'rust-sync' },
          createdBy: 'rust-ci',
          updatedAt: '2026-11-28T17:00:00Z',
        },
      ],
      revisions: [],
      receipts: [],
      metrics: [],
    });
    assert.equal(rustSyncRes.status, 200);
    assert.equal(rustSyncRes.json.mergedPatterns, 1);

    const nodeExport = await httpJson(nodeSrv.baseUrl, 'GET', '/api/agent/patterns/export', readAuth);
    assert.equal(nodeExport.status, 200);
    assert.equal(nodeExport.json.schemaVersion, PATTERN_SNAPSHOT_SCHEMA);
    assert.ok(nodeExport.json.patterns.some((p: { id: string }) => p.id === 'pat_rust_synced'));

    // 5. Live Node MCP (x4forge-mcp.cjs) against live Node server.ts for write key & read key
    const writeMcp = new NodeMcpClient(nodeSrv.baseUrl, writeKeyRes.json.token, workspaceId);
    try {
      const init = await writeMcp.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'pattern-parity-oracle', version: '1.0.0' },
      });
      assert.equal(init.error, undefined);
      writeMcp.notify('notifications/initialized', {});
      const list = await writeMcp.request('tools/list', {});
      const names: string[] = (list.result?.tools || []).map((t: { name: string }) => t.name);
      for (const expectedName of [
        'search_pattern_library',
        'export_pattern_library',
        'record_pattern_candidate',
        'record_pattern_receipt',
        'revert_pattern_promotion',
        'sync_pattern_library',
      ]) {
        assert.ok(names.includes(expectedName), `Write MCP missing ${expectedName}`);
      }
      const mcpSearch = await writeMcp.request('tools/call', {
        name: 'search_pattern_library',
        arguments: { domain: 'aiscript', q: 'pat_rust_synced' },
      });
      assert.equal(mcpSearch.result?.isError, undefined);
      assert.equal(JSON.parse(mcpSearch.result.content[0].text).count, 1);

      const mcpRec = await writeMcp.request('tools/call', {
        name: 'record_pattern_candidate',
        arguments: {
          id: 'pat_mcp_live',
          domain: 'lua',
          title: 'MCP Live Lua Pattern',
          intentSignature: 'lua.mcp.live',
          snippetBody: 'Helper.registerMenu("McpLiveMenu")',
          staticClean: true,
        },
      });
      assert.equal(mcpRec.result?.isError, undefined);
      assert.equal(JSON.parse(mcpRec.result.content[0].text).pattern.status, 'verified_static');

      const mcpExp = await writeMcp.request('tools/call', { name: 'export_pattern_library', arguments: {} });
      assert.equal(mcpExp.result?.isError, undefined);
      assert.ok(
        JSON.parse(mcpExp.result.content[0].text).patterns.some((p: { id: string }) => p.id === 'pat_mcp_live'),
      );
    } finally {
      await writeMcp.close();
    }

    const readMcp = new NodeMcpClient(nodeSrv.baseUrl, readKeyRes.json.token, workspaceId);
    try {
      await readMcp.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'pattern-parity-read', version: '1.0.0' },
      });
      readMcp.notify('notifications/initialized', {});
      const list = await readMcp.request('tools/list', {});
      const names: string[] = (list.result?.tools || []).map((t: { name: string }) => t.name);
      assert.ok(names.includes('search_pattern_library'));
      assert.ok(names.includes('export_pattern_library'));
      for (const writeOnly of [
        'record_pattern_candidate',
        'record_pattern_receipt',
        'revert_pattern_promotion',
        'sync_pattern_library',
      ]) {
        assert.ok(!names.includes(writeOnly), `Read MCP must not expose ${writeOnly}`);
      }
      const mcpReadSearch = await readMcp.request('tools/call', {
        name: 'search_pattern_library',
        arguments: { id: 'pat_mcp_live' },
      });
      assert.equal(mcpReadSearch.result?.isError, undefined);
      assert.equal(JSON.parse(mcpReadSearch.result.content[0].text).pattern.id, 'pat_mcp_live');
    } finally {
      await readMcp.close();
    }
  } finally {
    if (activeNodeSrv) await activeNodeSrv.stop();
    if (activeRustSrv) await activeRustSrv.stop();
  }
}

async function main(): Promise<void> {
  const tmp = physicalTmpRoot();
  let primaryError: unknown = null;
  let cleanupError: unknown = null;
  try {
    await runDirectStoreTests(tmp);
    await runLiveCrossRuntimeParityTests(tmp);
    console.log('pattern-library-parity-selftest PASS | wal=true | seeds=9 | cross_runtime=rust_and_node_shared_db');
  } catch (err) {
    primaryError = err;
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
    } catch (err) {
      cleanupError = err;
    }
  }
  if (primaryError !== null) {
    if (cleanupError !== null) {
      console.error('Pattern parity cleanup warning:', cleanupError);
    }
    throw primaryError;
  }
  if (cleanupError !== null) {
    throw cleanupError;
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
