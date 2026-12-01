/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * B93.1 — instance discovery.
 *
 * The sidecar's port changes every launch (observed: 3000, 62148, 57950, 49208, 60855) and nothing
 * on disk told anyone what it was. External agents were reduced to scanning up to 40 ports at the
 * start of every session to find the tool they were about to use. The token file made it worse: it
 * is written to `process.cwd()`, which for the PACKAGED sidecar is `app/` inside the extension
 * install directory — unfindable in practice, and it never carried the port anyway.
 *
 * This writes one well-known record per running instance:
 *
 *   ~/.x4forge/instances/<pid>.json   { port, pid, startedAt, cwd, mode, version? }
 *   ~/.x4forge/latest.json            a copy of the most recently started instance
 *
 * Deliberate choices:
 *  - PER-USER HOME, never a mod/game/workspace directory. Discovery is address metadata only;
 *    session credentials stay with the owning Studio/extension process and external agents use
 *    named, scoped `x4fk_` keys.
 *  - 0600 where the platform honours it.
 *  - Records whose process is dead are pruned on startup, so a crashed instance can never send a
 *    caller to a port that is now something else entirely.
 *  - `latest.json` is a convenience for the common single-instance case; `instances/` remains the
 *    truth when the standalone app and a sidecar run at once.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { canonicalDirectoryPath, isCanonicalSameOrDescendant } from './pathRoles.js';
import { atomicWriteFile } from './workspaceState.js';

export const ISOLATED_DISCOVERY_MODES = new Set(['dev-build', 'release-host', 'lab']);
export const INSTANCE_HEARTBEAT_INTERVAL_MS = 10_000;
export const INSTANCE_HEARTBEAT_STALE_MS = 45_000;

export interface InstanceRecord {
  port: number;
  pid: number;
  startedAt: string;
  /** Latest ISO-8601 liveness heartbeat written while the instance is running. */
  aliveAt?: string;
  cwd: string;
  /** 'standalone' = the dev/prod app; 'sidecar' = spawned by the IDE extension. */
  mode: string;
  version?: string;
}

export interface InstanceLivenessVerdict {
  live: boolean;
  pidAlive: boolean;
  heartbeatFresh: boolean;
  heartbeatAgeMs: number | null;
  reason: 'ok' | 'missing' | 'dead_pid' | 'stale_heartbeat';
}

export function resolveHeartbeatIntervalMs(
  overrideMs?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (overrideMs !== undefined && Number.isFinite(overrideMs)) return Math.max(100, Math.floor(overrideMs));
  const raw = Number(env.X4FORGE_HEARTBEAT_INTERVAL_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.max(100, Math.floor(raw)) : INSTANCE_HEARTBEAT_INTERVAL_MS;
}

export function resolveHeartbeatStaleMs(
  overrideMs?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (overrideMs !== undefined && Number.isFinite(overrideMs)) return Math.max(250, Math.floor(overrideMs));
  const raw = Number(env.X4FORGE_HEARTBEAT_STALE_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.max(250, Math.floor(raw)) : INSTANCE_HEARTBEAT_STALE_MS;
}

export function defaultDiscoveryRoot(homeDir = os.homedir()): string {
  return path.join(homeDir, '.x4forge');
}

export function allowsDiscoveryForMode(
  mode: string | undefined,
  options: { override?: string | null; homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): boolean {
  const normalizedMode = String(mode ?? '').trim().toLowerCase();
  if (!ISOLATED_DISCOVERY_MODES.has(normalizedMode)) return true;
  const rawOverride = 'override' in options
    ? options.override
    : (options.env ?? process.env).X4FORGE_DISCOVERY_DIR;
  const explicit = rawOverride?.trim();
  if (!explicit || !path.isAbsolute(explicit) || /^(?:\\\\|\/\/)/.test(explicit)) return false;
  const defaultCanonical = canonicalDirectoryPath(defaultDiscoveryRoot(options.homeDir));
  const targetCanonical = canonicalDirectoryPath(explicit);
  if (!defaultCanonical || !targetCanonical) return false;
  return !isCanonicalSameOrDescendant(targetCanonical, defaultCanonical);
}

export function discoveryRoot(): string {
  // X4FORGE_DISCOVERY_DIR exists so tests never touch the real user profile.
  const override = process.env.X4FORGE_DISCOVERY_DIR?.trim();
  return override ? path.resolve(override) : defaultDiscoveryRoot();
}

export function instancesDir(): string { return path.join(discoveryRoot(), 'instances'); }
export function latestPath(): string { return path.join(discoveryRoot(), 'latest.json'); }
export function instancePath(pid: number): string { return path.join(instancesDir(), `${pid}.json`); }

/** True when a pid is still running. Used to drop records left by a crashed instance. */
export function pidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    // EPERM means the process exists but belongs to someone else — still alive.
    return error?.code === 'EPERM';
  }
}

function writeRestricted(target: string, contents: string): void {
  atomicWriteFile(target, contents, { mode: 0o600 });
}

/**
 * Accept only public address metadata from discovery files. Versions before 0.0.58 wrote the
 * sidecar bearer token into these records; projecting onto the current schema both prevents that
 * credential from being returned and gives startup pruning a deterministic migration path.
 */
function sanitizeRecord(value: unknown): InstanceRecord | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.port !== 'number' || !Number.isFinite(candidate.port)) return null;
  if (typeof candidate.pid !== 'number' || !Number.isFinite(candidate.pid)) return null;
  if (typeof candidate.startedAt !== 'string' || typeof candidate.cwd !== 'string' || typeof candidate.mode !== 'string') return null;
  const record: InstanceRecord = {
    port: candidate.port,
    pid: candidate.pid,
    startedAt: candidate.startedAt,
    cwd: candidate.cwd,
    mode: candidate.mode,
  };
  if (typeof candidate.version === 'string') record.version = candidate.version;
  if (typeof candidate.aliveAt === 'string' && candidate.aliveAt.trim() && Number.isFinite(Date.parse(candidate.aliveAt))) {
    record.aliveAt = candidate.aliveAt.trim();
  }
  return record;
}

function readSanitizedRecord(target: string, migrateLegacy = true): InstanceRecord | null {
  const parsed = JSON.parse(fs.readFileSync(target, 'utf8')) as unknown;
  const sanitized = sanitizeRecord(parsed);
  if (!sanitized || !migrateLegacy) return sanitized;
  const canonical = JSON.stringify(sanitized, null, 2);
  if (JSON.stringify(parsed, null, 2) !== canonical) writeRestricted(target, canonical);
  return sanitized;
}

/**
 * Remove records whose process is gone, so discovery cannot point at a dead port.
 *
 * `latest.json` is pruned too. A reader that trusts it blindly — which is the whole point of a
 * well-known path — would otherwise be sent to a port that is now closed or, worse, owned by
 * something else entirely. Observed for real: a test harness on 8972 published here, exited, and
 * left a record advertising a dead port.
 */
export function pruneDeadInstances(): number {
  let pruned = 0;
  try {
    const dir = instancesDir();
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.json')) continue;
        const target = path.join(dir, name);
        const pid = Number(name.replace(/\.json$/, ''));
        try { readSanitizedRecord(target); } catch { /* a torn record is handled by liveness below */ }
        if (pidAlive(pid)) continue;
        try { fs.rmSync(target, { force: true }); pruned++; } catch { /* best effort */ }
      }
    }
    const latestFile = latestPath();
    if (fs.existsSync(latestFile)) {
      let stale = true;
      try { stale = !pidAlive(readSanitizedRecord(latestFile)?.pid ?? 0); } catch { stale = true; }
      if (stale) {
        const survivors = listInstances();
        if (survivors.length) writeRestricted(latestFile, JSON.stringify(survivors[0], null, 2));
        else { fs.rmSync(latestFile, { force: true }); pruned++; }
      }
    }
  } catch { /* discovery must never break startup */ }
  return pruned;
}

/** List live instances, newest first. */
export function listInstances({ migrateLegacy = true }: { migrateLegacy?: boolean } = {}): InstanceRecord[] {
  const out: InstanceRecord[] = [];
  try {
    const dir = instancesDir();
    if (!fs.existsSync(dir)) return out;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const rec = readSanitizedRecord(path.join(dir, name), migrateLegacy);
        if (rec && typeof rec.port === 'number' && pidAlive(rec.pid)) out.push(rec);
      } catch { /* a torn record must not hide the others */ }
    }
  } catch { /* ignore */ }
  return out.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}

/**
 * Inspect a discovery record's OS process liveness and `aliveAt` freshness without mutating disk.
 * Callers can distinguish a dead PID, a wedged/PID-reused stale heartbeat, and a healthy instance.
 */
export function inspectInstanceRecord(
  record: InstanceRecord | null | undefined,
  options: { nowMs?: number; staleAfterMs?: number; env?: NodeJS.ProcessEnv } = {},
): InstanceLivenessVerdict {
  if (!record) {
    return { live: false, pidAlive: false, heartbeatFresh: false, heartbeatAgeMs: null, reason: 'missing' };
  }
  const nowMs = options.nowMs ?? Date.now();
  const staleMs = resolveHeartbeatStaleMs(options.staleAfterMs, options.env);
  const parsed = Date.parse(record.aliveAt || record.startedAt);
  const ageMs = Number.isFinite(parsed) ? Math.max(0, nowMs - parsed) : null;
  const fresh = ageMs !== null && ageMs <= staleMs;
  const alive = pidAlive(record.pid);
  if (!alive) {
    return { live: false, pidAlive: false, heartbeatFresh: false, heartbeatAgeMs: ageMs, reason: 'dead_pid' };
  }
  if (record.aliveAt && !fresh) {
    return { live: false, pidAlive: true, heartbeatFresh: false, heartbeatAgeMs: ageMs, reason: 'stale_heartbeat' };
  }
  return { live: true, pidAlive: true, heartbeatFresh: fresh, heartbeatAgeMs: ageMs, reason: 'ok' };
}

/**
 * Publish this instance. Returns the paths written so startup can log them — an agent that can
 * read the log then knows where to look without being told.
 */
export function publishInstance(record: InstanceRecord): { instanceFile: string; latestFile: string } | null {
  try {
    if (!allowsDiscoveryForMode(record.mode)) return null;
    pruneDeadInstances();
    const safeRecord = sanitizeRecord(record);
    if (!safeRecord) return null;
    if (!safeRecord.aliveAt) safeRecord.aliveAt = new Date().toISOString();
    const body = JSON.stringify(safeRecord, null, 2);
    const instanceFile = instancePath(record.pid);
    writeRestricted(instanceFile, body);
    const latestFile = latestPath();
    writeRestricted(latestFile, body);
    return { instanceFile, latestFile };
  } catch {
    // Discovery is a convenience: never let it stop the server from starting.
    return null;
  }
}

/** Update `aliveAt` on a live instance's discovery record and matching `latest.json`. */
export function touchInstanceHeartbeat(
  pid: number,
  options: { mode?: string; nowIso?: string } = {},
): string | null {
  try {
    if (options.mode && !allowsDiscoveryForMode(options.mode)) return null;
    const target = instancePath(pid);
    if (!fs.existsSync(target)) return null;
    const current = readSanitizedRecord(target, false);
    if (!current || current.pid !== pid) return null;
    const aliveAt = options.nowIso ?? new Date().toISOString();
    const next: InstanceRecord = { ...current, aliveAt };
    const body = JSON.stringify(next, null, 2);
    writeRestricted(target, body);
    const latestFile = latestPath();
    if (fs.existsSync(latestFile)) {
      try {
        const latest = readSanitizedRecord(latestFile, false);
        if (latest && latest.pid === pid && latest.startedAt === current.startedAt && latest.port === current.port) {
          writeRestricted(latestFile, body);
        }
      } catch { /* latest.json may be transiently replaced by another instance */ }
    }
    return aliveAt;
  } catch {
    return null;
  }
}

/** Start a background `.unref()` heartbeat timer updating `aliveAt`; returns an idempotent stop hook. */
export function startInstanceHeartbeat(
  pid: number,
  options: { mode?: string; intervalMs?: number } = {},
): () => void {
  let stopped = false;
  const intervalMs = resolveHeartbeatIntervalMs(options.intervalMs);
  const timer = setInterval(() => {
    if (stopped) return;
    touchInstanceHeartbeat(pid, { mode: options.mode });
  }, intervalMs);
  timer.unref?.();
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
}

/** Remove this instance's record on shutdown. `latest.json` is repointed if it named us. */
export function unpublishInstance(pid: number, mode = process.env.X4_FORGE_MODE): void {
  try {
    if (mode && !allowsDiscoveryForMode(mode)) return;
    fs.rmSync(instancePath(pid), { force: true });
    const latestFile = latestPath();
    const latest = readSanitizedRecord(latestFile, false);
    if (latest?.pid !== pid) return;
    const remaining = listInstances({ migrateLegacy: false });
    // Another instance may have published while we were enumerating survivors.
    const current = readSanitizedRecord(latestFile, false);
    if (current?.pid !== pid || current.startedAt !== latest.startedAt || current.port !== latest.port) return;
    if (!remaining.length) {
      fs.rmSync(latestFile, { force: true });
      return;
    }
    writeRestricted(latestFile, JSON.stringify(remaining[0], null, 2));
  } catch { /* shutdown must not throw */ }
}

export function runInstanceDiscoverySelftest(): { pass: boolean; checks: Array<{ name: string; pass: boolean; detail?: string }> } {
  const checks: Array<{ name: string; pass: boolean; detail?: string }> = [];
  const ok = (name: string, pass: boolean, detail?: string) => checks.push({ name, pass: !!pass, detail });
  const saved = process.env.X4FORGE_DISCOVERY_DIR;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'x4-discovery-selftest-'));
  try {
    process.env.X4FORGE_DISCOVERY_DIR = scratch;

    const mine: InstanceRecord = {
      port: 54321, pid: process.pid,
      startedAt: new Date(0).toISOString(), cwd: scratch, mode: 'standalone',
    };
    const written = publishInstance(mine);
    ok('publishes an instance record', !!written && fs.existsSync(written.instanceFile));
    ok('mirrors it to latest.json', fs.existsSync(latestPath()));

    const latest = JSON.parse(fs.readFileSync(latestPath(), 'utf8'));
    ok('latest carries the port', latest.port === 54321, String(latest.port));
    ok('publish populates aliveAt', typeof latest.aliveAt === 'string' && Number.isFinite(Date.parse(latest.aliveAt)));
    ok('discovery never carries a session credential', !Object.prototype.hasOwnProperty.call(latest, 'token'));
    ok('discovery lives OUTSIDE any mod/game directory', !/extensions|X4 Foundations/i.test(discoveryRoot()), discoveryRoot());

    const touchedAt = '2026-12-01T12:34:56.000Z';
    const touched = touchInstanceHeartbeat(process.pid, { nowIso: touchedAt });
    const touchedInst = JSON.parse(fs.readFileSync(instancePath(process.pid), 'utf8'));
    const touchedLatest = JSON.parse(fs.readFileSync(latestPath(), 'utf8'));
    ok('touchInstanceHeartbeat updates instance and latest aliveAt',
      touched === touchedAt && touchedInst.aliveAt === touchedAt && touchedLatest.aliveAt === touchedAt);
    const freshVerdict = inspectInstanceRecord(touchedLatest, { nowMs: Date.parse(touchedAt) + 5_000, staleAfterMs: 30_000 });
    ok('inspectInstanceRecord reports fresh live instance ok',
      freshVerdict.live && freshVerdict.heartbeatFresh && freshVerdict.reason === 'ok');
    const staleVerdict = inspectInstanceRecord(touchedLatest, { nowMs: Date.parse(touchedAt) + 60_000, staleAfterMs: 30_000 });
    ok('inspectInstanceRecord reports stale_heartbeat when aliveAt exceeds threshold',
      !staleVerdict.live && staleVerdict.pidAlive && !staleVerdict.heartbeatFresh && staleVerdict.reason === 'stale_heartbeat');
    const deadVerdict = inspectInstanceRecord({ ...touchedLatest, pid: 999999999 }, { nowMs: Date.parse(touchedAt) + 1_000 });
    ok('inspectInstanceRecord reports dead_pid for missing process',
      !deadVerdict.live && !deadVerdict.pidAlive && deadVerdict.reason === 'dead_pid');

    if (process.platform !== 'win32') {
      const mode = fs.statSync(latestPath()).mode & 0o777;
      ok('record is owner-only (0600)', mode === 0o600, mode.toString(8));
    } else {
      ok('record is owner-only (0600) [posix-only assertion]', true, 'skipped on win32');
    }

    // Upgrade migration: legacy records must lose bearer tokens even when Windows has reused the
    // recorded PID, because PID liveness alone cannot prove process identity.
    const legacy = { ...mine, token: 'legacy-session-secret', futureSecret: 'also-private' };
    writeRestricted(instancePath(process.pid), JSON.stringify(legacy, null, 2));
    writeRestricted(latestPath(), JSON.stringify(legacy, null, 2));
    pruneDeadInstances();
    const migratedInstance = JSON.parse(fs.readFileSync(instancePath(process.pid), 'utf8'));
    const migratedLatest = JSON.parse(fs.readFileSync(latestPath(), 'utf8'));
    ok('startup strips legacy credentials from a live instance record', !('token' in migratedInstance) && !('futureSecret' in migratedInstance));
    ok('startup strips legacy credentials from latest.json', !('token' in migratedLatest) && !('futureSecret' in migratedLatest));
    ok('listed discovery records expose only public metadata', !('token' in (listInstances()[0] as InstanceRecord & { token?: string })));

    // A stale latest.json is the dangerous case: callers trust the well-known path blindly.
    writeRestricted(latestPath(), JSON.stringify({ ...mine, pid: 999999998, port: 8972 }, null, 2));
    pruneDeadInstances();
    const afterStale = JSON.parse(fs.readFileSync(latestPath(), 'utf8'));
    ok('a stale latest.json is repointed at a live instance', afterStale.pid === process.pid, `pid=${afterStale.pid}`);

    // A record from a dead process must never be served to a caller.
    const deadPid = 999999999;
    writeRestricted(instancePath(deadPid), JSON.stringify({ ...mine, pid: deadPid, port: 9 }, null, 2));
    ok('a dead instance is not listed', !listInstances().some(r => r.pid === deadPid));
    const pruned = pruneDeadInstances();
    ok('a dead instance is pruned from disk', pruned >= 1 && !fs.existsSync(instancePath(deadPid)), `pruned=${pruned}`);
    ok('the live instance survives pruning', fs.existsSync(instancePath(process.pid)));

    // A torn record must not hide healthy ones.
    writeRestricted(path.join(instancesDir(), '123456789.json'), '{"port":');
    ok('a torn record does not break listing', listInstances().some(r => r.pid === process.pid));

    unpublishInstance(process.pid);
    ok('shutdown removes the record', !fs.existsSync(instancePath(process.pid)));
    ok('shutdown clears latest when nothing is left', !fs.existsSync(latestPath()));
    ok('touchInstanceHeartbeat refuses to resurrect unpublished record',
      touchInstanceHeartbeat(process.pid, { nowIso: '2026-12-01T12:35:00.000Z' }) === null
      && !fs.existsSync(instancePath(process.pid)));

    const fakeHome = path.join(scratch, 'fake-home');
    const fakeDefault = defaultDiscoveryRoot(fakeHome);
    for (const mode of ['dev-build', 'release-host', 'lab', ' RELEASE-HOST ']) {
      ok(`${mode.trim()} refuses missing discovery dir`, !allowsDiscoveryForMode(mode, { override: undefined, homeDir: fakeHome }));
      ok(`${mode.trim()} refuses default discovery root`, !allowsDiscoveryForMode(mode, { override: fakeDefault, homeDir: fakeHome }));
      ok(`${mode.trim()} refuses nested default discovery dir`, !allowsDiscoveryForMode(mode, { override: path.join(fakeDefault, 'nested'), homeDir: fakeHome }));
      ok(`${mode.trim()} accepts explicit isolated discovery dir`, allowsDiscoveryForMode(mode, { override: path.join(scratch, 'isolated'), homeDir: fakeHome }));
    }
    if (process.platform === 'win32') {
      ok('windows case-folded default discovery root refused', !allowsDiscoveryForMode('dev-build', { override: fakeDefault.toUpperCase(), homeDir: fakeHome }));
    }
    ok('sidecar allows default discovery root', allowsDiscoveryForMode('sidecar', { override: undefined, homeDir: fakeHome }));
    ok('standalone allows default discovery root', allowsDiscoveryForMode('standalone', { override: undefined, homeDir: fakeHome }));
    delete process.env.X4FORGE_DISCOVERY_DIR;
    ok('publishInstance refuses release-host without explicit isolated dir', publishInstance({ ...mine, mode: 'release-host' }) === null);
    process.env.X4FORGE_DISCOVERY_DIR = scratch;
  } finally {
    if (saved === undefined) delete process.env.X4FORGE_DISCOVERY_DIR; else process.env.X4FORGE_DISCOVERY_DIR = saved;
    try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  return { pass: checks.every(c => c.pass), checks };
}
