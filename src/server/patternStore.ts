/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * UI-P8B — Durable Node SQLite WAL Pattern & Optimization Library store.
 *
 * Shares the exact schema (`patterns`, `pattern_revisions`, `pattern_receipts`,
 * `pattern_metrics`) and lifecycle contract with `rust/crates/x4-serve/src/patterns.rs`
 * so Node `server.ts` and Rust `x4forge serve` can read and mutate the same WAL `forge.db`.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import {
  PATTERN_SNAPSHOT_SCHEMA,
  buildBuiltinSeedPatterns,
  checkPatternPortability,
  evaluatePatternPromotion,
  isValidPatternDomain,
  isValidPatternId,
  isValidPatternStatus,
  patternStatusRank,
  type PatternDomain,
  type PatternMetric,
  type PatternReceipt,
  type PatternRecord,
  type PatternRevision,
  type PatternSnapshotV1,
  type PatternStatus,
  type PortabilityResult,
} from '../lib/patternLibrary';

type SqliteDb = {
  pragma(sql: string, options?: { simple?: boolean }): unknown;
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStatement;
  transaction<T>(fn: () => T): (() => T) & { immediate: () => T };
  close(): void;
};

type SqliteStatement = {
  run(...params: unknown[]): { changes: number };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
};

let cachedDriver: (new (filename: string, options?: { timeout?: number }) => SqliteDb) | null = null;

function loadSqliteDriver(): new (filename: string, options?: { timeout?: number }) => SqliteDb {
  if (cachedDriver) return cachedDriver;
  const req = createRequire(typeof __filename !== 'undefined' ? __filename : import.meta.url);
  cachedDriver = req('better-sqlite3') as new (
    filename: string,
    options?: { timeout?: number },
  ) => SqliteDb;
  return cachedDriver;
}

export class PatternStoreError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PatternStoreError';
  }
}

export interface SearchPatternsInput {
  id?: string;
  domain?: string;
  status?: string;
  q?: string;
  includeSuperseded?: boolean;
}

export interface EnrichedPatternRecord extends PatternRecord {
  latestReceipt: PatternReceipt | null;
  latestMetric: PatternMetric | null;
}

export interface SearchPatternsResult {
  ok: true;
  count: number;
  patterns: EnrichedPatternRecord[] | [PatternRecord];
  pattern?: PatternRecord;
  latestReceipt?: PatternReceipt | null;
  latestMetric?: PatternMetric | null;
  revisions?: PatternRevision[];
  receipts?: PatternReceipt[];
  metrics?: PatternMetric[];
}

export interface RecordCandidateInput {
  id: string;
  domain: string;
  title: string;
  intentSignature: string;
  snippetBody: string;
  antiPatternBody?: string;
  rationale?: string;
  provenance?: Record<string, unknown>;
  createdBy?: string;
  staticClean?: boolean;
  modId?: string;
  allowedModGlobals?: string[];
}

export interface RecordReceiptMetricInput {
  pitfallCount?: number;
  pollingTimerCount?: number;
  runtimeCostMs?: number;
}

export interface RecordReceiptInput {
  patternId: string;
  modId: string;
  sourceHash: string;
  staticClean: boolean;
  gameSessionId?: string;
  debugLogClean?: boolean;
  portable?: boolean;
  allowedModGlobals?: string[];
  metrics?: RecordReceiptMetricInput;
}

function genPrefixedId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function cmpCodepoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseProvenance(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function mapPatternRow(row: Record<string, unknown>): PatternRecord {
  const domainRaw = String(row.domain ?? 'md');
  const statusRaw = String(row.status ?? 'draft');
  return {
    id: String(row.id),
    domain: (isValidPatternDomain(domainRaw) ? domainRaw : 'md') as PatternDomain,
    title: String(row.title ?? ''),
    intentSignature: String(row.intent_signature ?? ''),
    status: (isValidPatternStatus(statusRaw) ? statusRaw : 'draft') as PatternStatus,
    version: Number(row.version ?? 1),
    supersededBy: row.superseded_by == null ? null : String(row.superseded_by),
    snippetBody: String(row.snippet_body ?? ''),
    antiPatternBody: String(row.anti_pattern_body ?? ''),
    rationale: String(row.rationale ?? ''),
    provenance: parseProvenance(row.provenance_json),
    createdBy: String(row.created_by ?? 'builtin'),
    updatedAt: String(row.updated_at ?? ''),
  };
}

function mapRevisionRow(row: Record<string, unknown>): PatternRevision {
  const prevRaw = String(row.previous_status ?? 'none');
  const nextRaw = String(row.next_status ?? 'draft');
  return {
    revisionId: String(row.revision_id),
    patternId: String(row.pattern_id),
    diffSummary: String(row.diff_summary ?? ''),
    previousStatus: (prevRaw === 'none'
      ? 'none'
      : isValidPatternStatus(prevRaw)
        ? prevRaw
        : 'draft') as PatternRevision['previousStatus'],
    nextStatus: (isValidPatternStatus(nextRaw) ? nextRaw : 'draft') as PatternStatus,
    previousSupersededBy: row.previous_superseded_by == null ? null : String(row.previous_superseded_by),
    nextSupersededBy: row.next_superseded_by == null ? null : String(row.next_superseded_by),
    actor: String(row.actor ?? 'system'),
    createdAt: String(row.created_at ?? ''),
  };
}

function mapReceiptRow(row: Record<string, unknown>): PatternReceipt {
  return {
    receiptId: String(row.receipt_id),
    patternId: String(row.pattern_id),
    modId: String(row.mod_id ?? ''),
    sourceHash: String(row.source_hash ?? ''),
    staticClean: Number(row.static_clean ?? 0) !== 0,
    gameSessionId: String(row.game_session_id ?? ''),
    debugLogClean: Number(row.debug_log_clean ?? 0) !== 0,
    portable: Number(row.portable ?? 0) !== 0,
    verifiedAt: String(row.verified_at ?? ''),
  };
}

function mapMetricRow(row: Record<string, unknown>): PatternMetric {
  return {
    metricId: String(row.metric_id),
    patternId: String(row.pattern_id),
    pitfallCount: Number(row.pitfall_count ?? 0),
    pollingTimerCount: Number(row.polling_timer_count ?? 0),
    runtimeCostMs: Number(row.runtime_cost_ms ?? 0),
    measuredAt: String(row.measured_at ?? ''),
  };
}

const PATTERN_DDL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS patterns (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  title TEXT NOT NULL,
  intent_signature TEXT NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  superseded_by TEXT REFERENCES patterns(id),
  snippet_body TEXT NOT NULL,
  anti_pattern_body TEXT NOT NULL DEFAULT '',
  rationale TEXT NOT NULL DEFAULT '',
  provenance_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL DEFAULT 'builtin',
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_patterns_domain_status ON patterns(domain, status);
CREATE INDEX IF NOT EXISTS idx_patterns_intent ON patterns(domain, intent_signature);

CREATE TABLE IF NOT EXISTS pattern_revisions (
  revision_id TEXT PRIMARY KEY,
  pattern_id TEXT NOT NULL REFERENCES patterns(id) ON DELETE CASCADE,
  diff_summary TEXT NOT NULL,
  previous_status TEXT NOT NULL,
  next_status TEXT NOT NULL,
  previous_superseded_by TEXT,
  next_superseded_by TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pattern_revisions_pid ON pattern_revisions(pattern_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pattern_receipts (
  receipt_id TEXT PRIMARY KEY,
  pattern_id TEXT NOT NULL REFERENCES patterns(id) ON DELETE CASCADE,
  mod_id TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  static_clean INTEGER NOT NULL,
  game_session_id TEXT NOT NULL DEFAULT '',
  debug_log_clean INTEGER NOT NULL DEFAULT 0,
  portable INTEGER NOT NULL DEFAULT 0,
  verified_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pattern_receipts_pid ON pattern_receipts(pattern_id, verified_at DESC);

CREATE TABLE IF NOT EXISTS pattern_metrics (
  metric_id TEXT PRIMARY KEY,
  pattern_id TEXT NOT NULL REFERENCES patterns(id) ON DELETE CASCADE,
  pitfall_count INTEGER NOT NULL DEFAULT 0,
  polling_timer_count INTEGER NOT NULL DEFAULT 0,
  runtime_cost_ms REAL NOT NULL DEFAULT 0.0,
  measured_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pattern_metrics_pid ON pattern_metrics(pattern_id, measured_at DESC);
`;

export class PatternStore {
  private readonly db: SqliteDb;
  private closed = false;

  constructor(public readonly dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const Driver = loadSqliteDriver();
    this.db = new Driver(dbPath, { timeout: 5000 });
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(PATTERN_DDL);
    this.seedDefaults();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private seedDefaults(): void {
    const seeds = buildBuiltinSeedPatterns();
    const metaStmt = this.db.prepare(
      "INSERT INTO meta(key, value) VALUES ('pattern_schema_version', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    const seedStmt = this.db.prepare(
      `INSERT OR IGNORE INTO patterns
       (id, domain, title, intent_signature, status, version, superseded_by,
        snippet_body, anti_pattern_body, rationale, provenance_json, created_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
    );
    const tx = this.db.transaction(() => {
      metaStmt.run();
      for (const seed of seeds) {
        seedStmt.run(
          seed.id,
          seed.domain,
          seed.title,
          seed.intentSignature,
          seed.status,
          seed.version,
          seed.snippetBody,
          seed.antiPatternBody,
          seed.rationale,
          JSON.stringify(seed.provenance ?? {}),
          seed.createdBy,
          seed.updatedAt,
        );
      }
    });
    tx.immediate();
  }

  private getPatternById(id: string): PatternRecord | null {
    const row = this.db.prepare(
      `SELECT id, domain, title, intent_signature, status, version, superseded_by,
              snippet_body, anti_pattern_body, rationale, provenance_json, created_by, updated_at
       FROM patterns WHERE id = ?`,
    ).get(id);
    return row ? mapPatternRow(row) : null;
  }

  private latestReceipt(patternId: string): PatternReceipt | null {
    const row = this.db.prepare(
      `SELECT receipt_id, pattern_id, mod_id, source_hash, static_clean, game_session_id,
              debug_log_clean, portable, verified_at
       FROM pattern_receipts WHERE pattern_id = ? ORDER BY rowid DESC LIMIT 1`,
    ).get(patternId);
    return row ? mapReceiptRow(row) : null;
  }

  private latestMetric(patternId: string): PatternMetric | null {
    const row = this.db.prepare(
      `SELECT metric_id, pattern_id, pitfall_count, polling_timer_count, runtime_cost_ms, measured_at
       FROM pattern_metrics WHERE pattern_id = ? ORDER BY rowid DESC LIMIT 1`,
    ).get(patternId);
    return row ? mapMetricRow(row) : null;
  }

  searchPatterns(filters: SearchPatternsInput = {}): SearchPatternsResult {
    const domainRaw = filters.domain?.trim().toLowerCase() || '';
    if (domainRaw && !isValidPatternDomain(domainRaw)) {
      throw new PatternStoreError(400, 'PATTERN_DOMAIN_INVALID', `Unsupported pattern domain '${filters.domain}'.`);
    }
    const statusRaw = filters.status?.trim().toLowerCase() || '';
    if (statusRaw && !isValidPatternStatus(statusRaw)) {
      throw new PatternStoreError(400, 'PATTERN_STATUS_INVALID', `Unsupported pattern status '${filters.status}'.`);
    }

    const id = filters.id?.trim() || '';
    if (id) {
      const pattern = this.getPatternById(id);
      if (!pattern) {
        throw new PatternStoreError(404, 'PATTERN_NOT_FOUND', `Pattern '${id}' not found.`);
      }
      const latestReceipt = this.latestReceipt(id);
      const latestMetric = this.latestMetric(id);
      const revisions = this.db.prepare(
        `SELECT revision_id, pattern_id, diff_summary, previous_status, next_status,
                previous_superseded_by, next_superseded_by, actor, created_at
         FROM pattern_revisions WHERE pattern_id = ? ORDER BY rowid DESC`,
      ).all(id).map(mapRevisionRow);
      const receipts = this.db.prepare(
        `SELECT receipt_id, pattern_id, mod_id, source_hash, static_clean, game_session_id,
                debug_log_clean, portable, verified_at
         FROM pattern_receipts WHERE pattern_id = ? ORDER BY rowid DESC`,
      ).all(id).map(mapReceiptRow);
      const metrics = this.db.prepare(
        `SELECT metric_id, pattern_id, pitfall_count, polling_timer_count, runtime_cost_ms, measured_at
         FROM pattern_metrics WHERE pattern_id = ? ORDER BY rowid DESC`,
      ).all(id).map(mapMetricRow);

      return {
        ok: true,
        count: 1,
        pattern,
        latestReceipt,
        latestMetric,
        revisions,
        receipts,
        metrics,
        patterns: [pattern],
      };
    }

    const rows = this.db.prepare(
      `SELECT id, domain, title, intent_signature, status, version, superseded_by,
              snippet_body, anti_pattern_body, rationale, provenance_json, created_by, updated_at
       FROM patterns`,
    ).all().map(mapPatternRow);

    const qLower = filters.q?.trim().toLowerCase() || '';
    const includeSuperseded = Boolean(filters.includeSuperseded);
    const filtered = rows.filter((p) => {
      if (domainRaw && p.domain !== domainRaw) return false;
      if (statusRaw) {
        if (p.status !== statusRaw) return false;
      } else if (!includeSuperseded && p.status === 'superseded') {
        return false;
      }
      if (qLower) {
        const provText = JSON.stringify(p.provenance ?? {}).toLowerCase();
        const hay = [
          p.id,
          p.title,
          p.intentSignature,
          p.snippetBody,
          p.antiPatternBody,
          p.rationale,
          provText,
        ];
        if (!hay.some(part => part.toLowerCase().includes(qLower))) {
          return false;
        }
      }
      return true;
    });

    filtered.sort((a, b) => (
      patternStatusRank(a.status) - patternStatusRank(b.status)
      || cmpCodepoint(a.domain, b.domain)
      || cmpCodepoint(a.id, b.id)
    ));

    const enriched: EnrichedPatternRecord[] = filtered.map((p) => ({
      ...p,
      latestReceipt: this.latestReceipt(p.id),
      latestMetric: this.latestMetric(p.id),
    }));

    return {
      ok: true,
      count: enriched.length,
      patterns: enriched,
    };
  }

  recordPatternCandidate(
    input: RecordCandidateInput,
    actorLabel: string,
  ): {
    ok: true;
    version: number;
    pattern: PatternRecord;
    portability: PortabilityResult;
    revision: PatternRevision;
  } {
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!isValidPatternId(id)) {
      throw new PatternStoreError(
        400,
        'PATTERN_ID_INVALID',
        'Pattern id must be 1..128 ASCII chars [a-zA-Z0-9_.-].',
      );
    }
    const domain = typeof input.domain === 'string' ? input.domain.trim().toLowerCase() : '';
    if (!isValidPatternDomain(domain)) {
      throw new PatternStoreError(400, 'PATTERN_DOMAIN_INVALID', `Unsupported pattern domain '${String(input.domain ?? '')}'.`);
    }
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const intentSignature = typeof input.intentSignature === 'string' ? input.intentSignature.trim() : '';
    const snippetBody = typeof input.snippetBody === 'string' ? input.snippetBody.trim() : '';
    if (!title || !intentSignature || !snippetBody) {
      throw new PatternStoreError(
        400,
        'PATTERN_INPUT_INVALID',
        "Non-empty 'title', 'intentSignature', and 'snippetBody' are required.",
      );
    }

    const antiPatternBody = typeof input.antiPatternBody === 'string' ? input.antiPatternBody.trim() : '';
    const rationale = typeof input.rationale === 'string' ? input.rationale.trim() : '';
    const provenanceObj = input.provenance && typeof input.provenance === 'object' && !Array.isArray(input.provenance)
      ? input.provenance
      : {};
    const provenanceJson = JSON.stringify(provenanceObj);
    const actor = actorLabel.trim() || 'Studio UI';
    const createdBy = (typeof input.createdBy === 'string' && input.createdBy.trim()) || actor;
    const modId = typeof input.modId === 'string' ? input.modId.trim() : '';
    const allowedGlobals = Array.isArray(input.allowedModGlobals)
      ? input.allowedModGlobals.filter((v): v is string => typeof v === 'string')
      : [];

    const portability = checkPatternPortability(snippetBody, modId, allowedGlobals);
    const staticVerifiedAllowed = input.staticClean === true && portability.portable;
    const now = new Date().toISOString();

    const tx = this.db.transaction(() => {
      const existing = this.getPatternById(id);
      let nextStatus: PatternStatus;
      let prevStatus: PatternRevision['previousStatus'];
      let version: number;
      let diffSummary: string;

      if (existing) {
        if (existing.status === 'canonical' || existing.status === 'superseded') {
          throw new PatternStoreError(
            409,
            'PATTERN_IMMUTABLE',
            `Pattern '${existing.id}' is '${existing.status}' and cannot be overwritten; create a new candidate id instead.`,
          );
        }
        nextStatus = existing.status === 'draft' && staticVerifiedAllowed
          ? 'verified_static'
          : existing.status;
        prevStatus = existing.status;
        version = existing.version + 1;
        diffSummary = `update candidate v${version}`;

        this.db.prepare(
          `UPDATE patterns
           SET domain = ?, title = ?, intent_signature = ?, status = ?, version = ?,
               snippet_body = ?, anti_pattern_body = ?, rationale = ?, provenance_json = ?, updated_at = ?
           WHERE id = ?`,
        ).run(
          domain,
          title,
          intentSignature,
          nextStatus,
          version,
          snippetBody,
          antiPatternBody,
          rationale,
          provenanceJson,
          now,
          id,
        );
      } else {
        nextStatus = staticVerifiedAllowed ? 'verified_static' : 'draft';
        prevStatus = 'none';
        version = 1;
        diffSummary = 'create candidate v1';

        this.db.prepare(
          `INSERT INTO patterns
           (id, domain, title, intent_signature, status, version, superseded_by,
            snippet_body, anti_pattern_body, rationale, provenance_json, created_by, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          domain,
          title,
          intentSignature,
          nextStatus,
          snippetBody,
          antiPatternBody,
          rationale,
          provenanceJson,
          createdBy,
          now,
        );
      }

      const revisionId = genPrefixedId('rev');
      this.db.prepare(
        `INSERT INTO pattern_revisions
         (revision_id, pattern_id, diff_summary, previous_status, next_status,
          previous_superseded_by, next_superseded_by, actor, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      ).run(revisionId, id, diffSummary, prevStatus, nextStatus, actor, now);

      const saved = this.getPatternById(id);
      if (!saved) {
        throw new PatternStoreError(500, 'SQLITE_ERROR', 'Saved pattern could not be loaded.');
      }
      const revision: PatternRevision = {
        revisionId,
        patternId: id,
        diffSummary,
        previousStatus: prevStatus,
        nextStatus,
        previousSupersededBy: null,
        nextSupersededBy: null,
        actor,
        createdAt: now,
      };
      return { ok: true as const, version, pattern: saved, portability, revision };
    });

    return tx.immediate();
  }

  recordPatternReceipt(
    input: RecordReceiptInput,
    actorLabel: string,
  ): {
    ok: true;
    pattern: PatternRecord;
    receipt: PatternReceipt;
    metric: PatternMetric | null;
    portability: PortabilityResult;
    promotedFrom: PatternStatus;
    promotedTo: PatternStatus;
    supersededPatternIds: string[];
    promotionBlockedReasons: string[];
  } {
    const patternId = typeof input.patternId === 'string' ? input.patternId.trim() : '';
    const modId = typeof input.modId === 'string' ? input.modId.trim() : '';
    const sourceHash = typeof input.sourceHash === 'string' ? input.sourceHash.trim() : '';
    if (!patternId || !modId || !sourceHash) {
      throw new PatternStoreError(
        400,
        'PATTERN_INPUT_INVALID',
        "Non-empty 'patternId', 'modId', and 'sourceHash' are required.",
      );
    }

    const staticClean = Boolean(input.staticClean);
    const gameSessionId = typeof input.gameSessionId === 'string' ? input.gameSessionId.trim() : '';
    const debugLogClean = Boolean(input.debugLogClean);
    const callerPortable = input.portable !== false;
    const allowedGlobals = Array.isArray(input.allowedModGlobals)
      ? input.allowedModGlobals.filter((v): v is string => typeof v === 'string')
      : [];
    const actor = actorLabel.trim() || 'Studio UI';
    const now = new Date().toISOString();

    const tx = this.db.transaction(() => {
      const cur = this.getPatternById(patternId);
      if (!cur) {
        throw new PatternStoreError(404, 'PATTERN_NOT_FOUND', `Pattern '${patternId}' not found.`);
      }
      if (cur.status === 'superseded') {
        throw new PatternStoreError(
          409,
          'PATTERN_SUPERSEDED',
          `Pattern '${patternId}' is already superseded; revert before re-promoting.`,
        );
      }

      const scan = checkPatternPortability(cur.snippetBody, modId, allowedGlobals);
      const effectivePortable = callerPortable && scan.portable;
      const receiptId = genPrefixedId('rcpt');

      this.db.prepare(
        `INSERT INTO pattern_receipts
         (receipt_id, pattern_id, mod_id, source_hash, static_clean, game_session_id,
          debug_log_clean, portable, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        receiptId,
        cur.id,
        modId,
        sourceHash,
        staticClean ? 1 : 0,
        gameSessionId,
        debugLogClean ? 1 : 0,
        effectivePortable ? 1 : 0,
        now,
      );

      const receipt: PatternReceipt = {
        receiptId,
        patternId: cur.id,
        modId,
        sourceHash,
        staticClean,
        gameSessionId,
        debugLogClean,
        portable: effectivePortable,
        verifiedAt: now,
      };

      let insertedMetric: PatternMetric | null = null;
      if (input.metrics && typeof input.metrics === 'object') {
        const metricId = genPrefixedId('met');
        const pitfallCount = Math.trunc(Number(input.metrics.pitfallCount ?? 0));
        const pollingTimerCount = Math.trunc(Number(input.metrics.pollingTimerCount ?? 0));
        const runtimeCostMs = Number(input.metrics.runtimeCostMs ?? 0);
        if (!Number.isFinite(pitfallCount) || !Number.isFinite(pollingTimerCount) || !Number.isFinite(runtimeCostMs)) {
          throw new PatternStoreError(400, 'PATTERN_INPUT_INVALID', 'Pattern metrics must contain finite numbers.');
        }
        this.db.prepare(
          `INSERT INTO pattern_metrics
           (metric_id, pattern_id, pitfall_count, polling_timer_count, runtime_cost_ms, measured_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(metricId, cur.id, pitfallCount, pollingTimerCount, runtimeCostMs, now);
        insertedMetric = {
          metricId,
          patternId: cur.id,
          pitfallCount,
          pollingTimerCount,
          runtimeCostMs,
          measuredAt: now,
        };
      }

      const incumbents = this.db.prepare(
        `SELECT id, domain, title, intent_signature, status, version, superseded_by,
                snippet_body, anti_pattern_body, rationale, provenance_json, created_by, updated_at
         FROM patterns
         WHERE domain = ? AND intent_signature = ? AND status = 'canonical' AND id != ?
         ORDER BY id ASC`,
      ).all(cur.domain, cur.intentSignature, cur.id).map(mapPatternRow);

      let targetStatus: PatternStatus = cur.status;
      let blockedReasons: string[] = [];
      const supersededPatternIds: string[] = [];

      if (incumbents.length === 0) {
        const decision = evaluatePatternPromotion(
          cur,
          receipt,
          insertedMetric,
          null,
          null,
          allowedGlobals,
        );
        targetStatus = decision.nextStatus;
        blockedReasons = decision.blockedReasons;
      } else {
        const firstIncumbent = incumbents[0];
        let allBeaten = true;
        let lastDecision = evaluatePatternPromotion(
          cur,
          receipt,
          insertedMetric,
          firstIncumbent,
          this.latestMetric(firstIncumbent.id),
          allowedGlobals,
        );
        blockedReasons = [...lastDecision.blockedReasons];

        for (let i = 1; i < incumbents.length; i++) {
          const inc = incumbents[i];
          const dec = evaluatePatternPromotion(
            cur,
            receipt,
            insertedMetric,
            inc,
            this.latestMetric(inc.id),
            allowedGlobals,
          );
          if (!dec.supersedesIncumbent) {
            allBeaten = false;
          }
          for (const reason of dec.blockedReasons) {
            if (!blockedReasons.includes(reason)) blockedReasons.push(reason);
          }
          lastDecision = dec;
        }

        if (allBeaten && lastDecision.nextStatus === 'canonical' && incumbents.every(inc => {
          const dec = evaluatePatternPromotion(
            cur,
            receipt,
            insertedMetric,
            inc,
            this.latestMetric(inc.id),
            allowedGlobals,
          );
          return dec.nextStatus === 'canonical' && dec.supersedesIncumbent;
        })) {
          targetStatus = 'canonical';
          for (const inc of incumbents) {
            this.db.prepare(
              `UPDATE patterns
               SET status = 'superseded', superseded_by = ?, version = version + 1, updated_at = ?
               WHERE id = ?`,
            ).run(cur.id, now, inc.id);
            this.db.prepare(
              `INSERT INTO pattern_revisions
               (revision_id, pattern_id, diff_summary, previous_status, next_status,
                previous_superseded_by, next_superseded_by, actor, created_at)
               VALUES (?, ?, ?, 'canonical', 'superseded', NULL, ?, ?, ?)`,
            ).run(
              genPrefixedId('rev'),
              inc.id,
              `superseded by canonical pattern '${cur.id}'`,
              cur.id,
              actor,
              now,
            );
            supersededPatternIds.push(inc.id);
          }
        } else {
          targetStatus = lastDecision.nextStatus;
        }
      }

      if (targetStatus !== cur.status) {
        this.db.prepare(
          `UPDATE patterns
           SET status = ?, superseded_by = NULL, version = version + 1, updated_at = ?
           WHERE id = ?`,
        ).run(targetStatus, now, cur.id);
        this.db.prepare(
          `INSERT INTO pattern_revisions
           (revision_id, pattern_id, diff_summary, previous_status, next_status,
            previous_superseded_by, next_superseded_by, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        ).run(
          genPrefixedId('rev'),
          cur.id,
          `auto-promote ${cur.status} -> ${targetStatus} (receipt ${receiptId})`,
          cur.status,
          targetStatus,
          cur.supersededBy ?? null,
          actor,
          now,
        );
      }

      const saved = this.getPatternById(cur.id);
      if (!saved) {
        throw new PatternStoreError(500, 'SQLITE_ERROR', 'Pattern vanished after promotion.');
      }

      return {
        ok: true as const,
        pattern: saved,
        receipt,
        metric: insertedMetric,
        portability: scan,
        promotedFrom: cur.status,
        promotedTo: targetStatus,
        supersededPatternIds,
        promotionBlockedReasons: blockedReasons,
      };
    });

    return tx.immediate();
  }

  revertPatternPromotion(
    patternId: string,
    actorLabel: string,
    reason = '',
  ): {
    ok: true;
    pattern: PatternRecord;
    restoredIncumbentIds: string[];
    revision: PatternRevision;
  } {
    const pid = typeof patternId === 'string' ? patternId.trim() : '';
    if (!pid) {
      throw new PatternStoreError(400, 'PATTERN_INPUT_INVALID', "Missing 'patternId'.");
    }
    const actor = actorLabel.trim() || 'Studio UI';
    const reasonNote = reason.trim() || 'operator rollback';
    const now = new Date().toISOString();

    const tx = this.db.transaction(() => {
      const cur = this.getPatternById(pid);
      if (!cur) {
        throw new PatternStoreError(404, 'PATTERN_NOT_FOUND', `Pattern '${pid}' not found.`);
      }

      const promoRow = this.db.prepare(
        `SELECT revision_id, pattern_id, diff_summary, previous_status, next_status,
                previous_superseded_by, next_superseded_by, actor, created_at
         FROM pattern_revisions
         WHERE pattern_id = ?
           AND previous_status != next_status
           AND previous_status != 'none'
           AND next_status = ?
           AND diff_summary NOT LIKE 'revert:%'
         ORDER BY rowid DESC LIMIT 1`,
      ).get(pid, cur.status);

      if (!promoRow) {
        throw new PatternStoreError(
          409,
          'PATTERN_REVERT_UNAVAILABLE',
          `Pattern '${pid}' has no prior promotion transition to revert.`,
        );
      }

      const promo = mapRevisionRow(promoRow);
      if (promo.previousStatus === 'none') {
        throw new PatternStoreError(
          409,
          'PATTERN_REVERT_UNAVAILABLE',
          `Pattern '${pid}' has no revertible prior status.`,
        );
      }
      const revertTargetStatus: PatternStatus = promo.previousStatus;
      this.db.prepare(
        `UPDATE patterns
         SET status = ?, superseded_by = ?, version = version + 1, updated_at = ?
         WHERE id = ?`,
      ).run(revertTargetStatus, promo.previousSupersededBy ?? null, now, pid);

      const revisionId = genPrefixedId('rev');
      const diffSummary = `revert: ${cur.status} -> ${revertTargetStatus} (${reasonNote})`;
      this.db.prepare(
        `INSERT INTO pattern_revisions
         (revision_id, pattern_id, diff_summary, previous_status, next_status,
          previous_superseded_by, next_superseded_by, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        revisionId,
        pid,
        diffSummary,
        cur.status,
        revertTargetStatus,
        cur.supersededBy ?? null,
        promo.previousSupersededBy ?? null,
        actor,
        now,
      );

      const supersededRows = this.db.prepare('SELECT id FROM patterns WHERE superseded_by = ? ORDER BY id ASC').all(pid);
      const restoredIncumbentIds: string[] = [];
      for (const row of supersededRows) {
        const incId = String(row.id);
        this.db.prepare(
          `UPDATE patterns
           SET status = 'canonical', superseded_by = NULL, version = version + 1, updated_at = ?
           WHERE id = ?`,
        ).run(now, incId);
        this.db.prepare(
          `INSERT INTO pattern_revisions
           (revision_id, pattern_id, diff_summary, previous_status, next_status,
            previous_superseded_by, next_superseded_by, actor, created_at)
           VALUES (?, ?, ?, 'superseded', 'canonical', ?, NULL, ?, ?)`,
        ).run(
          genPrefixedId('rev'),
          incId,
          `revert: restored to canonical after '${pid}' rollback`,
          pid,
          actor,
          now,
        );
        restoredIncumbentIds.push(incId);
      }

      const updated = this.getPatternById(pid);
      if (!updated) {
        throw new PatternStoreError(500, 'SQLITE_ERROR', 'Reverted pattern vanished.');
      }

      return {
        ok: true as const,
        pattern: updated,
        restoredIncumbentIds,
        revision: {
          revisionId,
          patternId: pid,
          diffSummary,
          previousStatus: cur.status,
          nextStatus: revertTargetStatus,
          previousSupersededBy: cur.supersededBy ?? null,
          nextSupersededBy: promo.previousSupersededBy ?? null,
          actor,
          createdAt: now,
        },
      };
    });

    return tx.immediate();
  }

  exportPatternsSnapshot(): PatternSnapshotV1 {
    const patterns = this.db.prepare(
      `SELECT id, domain, title, intent_signature, status, version, superseded_by,
              snippet_body, anti_pattern_body, rationale, provenance_json, created_by, updated_at
       FROM patterns ORDER BY id ASC`,
    ).all().map(mapPatternRow);

    const revisions = this.db.prepare(
      `SELECT revision_id, pattern_id, diff_summary, previous_status, next_status,
              previous_superseded_by, next_superseded_by, actor, created_at
       FROM pattern_revisions ORDER BY revision_id ASC`,
    ).all().map(mapRevisionRow);

    const receipts = this.db.prepare(
      `SELECT receipt_id, pattern_id, mod_id, source_hash, static_clean, game_session_id,
              debug_log_clean, portable, verified_at
       FROM pattern_receipts ORDER BY receipt_id ASC`,
    ).all().map(mapReceiptRow);

    const metrics = this.db.prepare(
      `SELECT metric_id, pattern_id, pitfall_count, polling_timer_count, runtime_cost_ms, measured_at
       FROM pattern_metrics ORDER BY metric_id ASC`,
    ).all().map(mapMetricRow);

    return {
      schemaVersion: PATTERN_SNAPSHOT_SCHEMA,
      exportedAt: new Date().toISOString(),
      patterns,
      revisions,
      receipts,
      metrics,
    };
  }

  importPatternsSnapshot(
    rawSnapshot: unknown,
    _actorLabel: string,
  ): {
    ok: true;
    mergedPatterns: number;
    skippedPatterns: number;
    insertedRevisions: number;
    insertedReceipts: number;
    insertedMetrics: number;
  } {
    void _actorLabel;
    if (!rawSnapshot || typeof rawSnapshot !== 'object' || Array.isArray(rawSnapshot)) {
      throw new PatternStoreError(400, 'PATTERN_SNAPSHOT_INVALID', 'Snapshot must be a JSON object.');
    }
    const obj = rawSnapshot as Record<string, unknown>;
    if (obj.schemaVersion !== PATTERN_SNAPSHOT_SCHEMA) {
      throw new PatternStoreError(
        400,
        'PATTERN_SNAPSHOT_INVALID',
        `Expected schemaVersion '${PATTERN_SNAPSHOT_SCHEMA}', got '${String(obj.schemaVersion ?? '')}'.`,
      );
    }
    if (!Array.isArray(obj.patterns)) {
      throw new PatternStoreError(400, 'PATTERN_SNAPSHOT_INVALID', "Snapshot must contain a 'patterns' array.");
    }
    if (obj.revisions !== undefined && !Array.isArray(obj.revisions)) {
      throw new PatternStoreError(400, 'PATTERN_SNAPSHOT_INVALID', "Snapshot 'revisions' must be an array.");
    }
    if (obj.receipts !== undefined && !Array.isArray(obj.receipts)) {
      throw new PatternStoreError(400, 'PATTERN_SNAPSHOT_INVALID', "Snapshot 'receipts' must be an array.");
    }
    if (obj.metrics !== undefined && !Array.isArray(obj.metrics)) {
      throw new PatternStoreError(400, 'PATTERN_SNAPSHOT_INVALID', "Snapshot 'metrics' must be an array.");
    }

    const patterns: PatternRecord[] = [];
    const incomingIds = new Set<string>();
    for (const item of obj.patterns) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new PatternStoreError(400, 'PATTERN_SNAPSHOT_INVALID', 'Invalid pattern entry in snapshot.');
      }
      const p = item as Record<string, unknown>;
      const id = typeof p.id === 'string' ? p.id : '';
      const domain = typeof p.domain === 'string' ? p.domain : '';
      const status = typeof p.status === 'string' ? p.status : '';
      const title = typeof p.title === 'string' ? p.title : '';
      const intentSignature = typeof p.intentSignature === 'string' ? p.intentSignature : '';
      const snippetBody = typeof p.snippetBody === 'string' ? p.snippetBody : '';
      const version = typeof p.version === 'number' && Number.isInteger(p.version) ? p.version : 0;
      const updatedAt = typeof p.updatedAt === 'string' && p.updatedAt.trim() ? p.updatedAt : new Date().toISOString();

      if (
        !isValidPatternId(id)
        || !isValidPatternDomain(domain)
        || !isValidPatternStatus(status)
        || !title.trim()
        || !intentSignature.trim()
        || !snippetBody.trim()
        || version < 1
      ) {
        throw new PatternStoreError(
          400,
          'PATTERN_SNAPSHOT_INVALID',
          `Snapshot contains invalid pattern entry '${id}'.`,
        );
      }
      if (p.supersededBy !== undefined && p.supersededBy !== null && typeof p.supersededBy !== 'string') {
        throw new PatternStoreError(
          400,
          'PATTERN_SNAPSHOT_INVALID',
          `Pattern '${id}' has invalid supersededBy value.`,
        );
      }
      incomingIds.add(id);
      patterns.push({
        id,
        domain,
        title,
        intentSignature,
        status,
        version,
        supersededBy: typeof p.supersededBy === 'string' && p.supersededBy.trim() ? p.supersededBy : null,
        snippetBody,
        antiPatternBody: typeof p.antiPatternBody === 'string' ? p.antiPatternBody : '',
        rationale: typeof p.rationale === 'string' ? p.rationale : '',
        provenance:
          p.provenance && typeof p.provenance === 'object' && !Array.isArray(p.provenance)
            ? (p.provenance as Record<string, unknown>)
            : {},
        createdBy: typeof p.createdBy === 'string' && p.createdBy.trim() ? p.createdBy : 'sync',
        updatedAt,
      });
    }

    const revisions = (obj.revisions as unknown[] | undefined ?? []).map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new PatternStoreError(400, 'PATTERN_SNAPSHOT_INVALID', 'Invalid revision entry in snapshot.');
      }
      const r = item as Record<string, unknown>;
      if (
        typeof r.revisionId !== 'string' || !r.revisionId.trim()
        || typeof r.patternId !== 'string' || !r.patternId.trim()
        || typeof r.diffSummary !== 'string'
        || typeof r.previousStatus !== 'string'
        || typeof r.nextStatus !== 'string'
        || typeof r.actor !== 'string'
        || typeof r.createdAt !== 'string'
      ) {
        throw new PatternStoreError(400, 'PATTERN_SNAPSHOT_INVALID', 'Invalid revision entry fields in snapshot.');
      }
      return {
        revisionId: r.revisionId,
        patternId: r.patternId,
        diffSummary: r.diffSummary,
        previousStatus: r.previousStatus,
        nextStatus: r.nextStatus,
        previousSupersededBy: typeof r.previousSupersededBy === 'string' ? r.previousSupersededBy : null,
        nextSupersededBy: typeof r.nextSupersededBy === 'string' ? r.nextSupersededBy : null,
        actor: r.actor,
        createdAt: r.createdAt,
      };
    });

    const receipts = (obj.receipts as unknown[] | undefined ?? []).map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new PatternStoreError(400, 'PATTERN_SNAPSHOT_INVALID', 'Invalid receipt entry in snapshot.');
      }
      const r = item as Record<string, unknown>;
      if (
        typeof r.receiptId !== 'string' || !r.receiptId.trim()
        || typeof r.patternId !== 'string' || !r.patternId.trim()
        || typeof r.modId !== 'string'
        || typeof r.sourceHash !== 'string'
        || typeof r.staticClean !== 'boolean'
        || typeof r.gameSessionId !== 'string'
        || typeof r.debugLogClean !== 'boolean'
        || typeof r.portable !== 'boolean'
        || typeof r.verifiedAt !== 'string'
      ) {
        throw new PatternStoreError(400, 'PATTERN_SNAPSHOT_INVALID', 'Invalid receipt entry fields in snapshot.');
      }
      return r as unknown as PatternReceipt;
    });

    const metrics = (obj.metrics as unknown[] | undefined ?? []).map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new PatternStoreError(400, 'PATTERN_SNAPSHOT_INVALID', 'Invalid metric entry in snapshot.');
      }
      const m = item as Record<string, unknown>;
      if (
        typeof m.metricId !== 'string' || !m.metricId.trim()
        || typeof m.patternId !== 'string' || !m.patternId.trim()
        || typeof m.pitfallCount !== 'number' || !Number.isFinite(m.pitfallCount)
        || typeof m.pollingTimerCount !== 'number' || !Number.isFinite(m.pollingTimerCount)
        || typeof m.runtimeCostMs !== 'number' || !Number.isFinite(m.runtimeCostMs)
        || typeof m.measuredAt !== 'string'
      ) {
        throw new PatternStoreError(400, 'PATTERN_SNAPSHOT_INVALID', 'Invalid metric entry fields in snapshot.');
      }
      return m as unknown as PatternMetric;
    });

    const tx = this.db.transaction(() => {
      const existingRows = this.db.prepare('SELECT id FROM patterns').all();
      const existingIds = new Set(existingRows.map(r => String(r.id)));
      const knownPattern = (pid: string) => incomingIds.has(pid) || existingIds.has(pid);

      for (const p of patterns) {
        if (p.supersededBy && !knownPattern(p.supersededBy)) {
          throw new PatternStoreError(
            400,
            'PATTERN_SNAPSHOT_INVALID',
            `Pattern '${p.id}' references unknown supersededBy '${p.supersededBy}'.`,
          );
        }
      }
      for (const r of revisions) {
        if (!knownPattern(r.patternId)) {
          throw new PatternStoreError(
            400,
            'PATTERN_SNAPSHOT_INVALID',
            `Revision '${r.revisionId}' references unknown pattern '${r.patternId}'.`,
          );
        }
      }
      for (const r of receipts) {
        if (!knownPattern(r.patternId)) {
          throw new PatternStoreError(
            400,
            'PATTERN_SNAPSHOT_INVALID',
            `Receipt '${r.receiptId}' references unknown pattern '${r.patternId}'.`,
          );
        }
      }
      for (const m of metrics) {
        if (!knownPattern(m.patternId)) {
          throw new PatternStoreError(
            400,
            'PATTERN_SNAPSHOT_INVALID',
            `Metric '${m.metricId}' references unknown pattern '${m.patternId}'.`,
          );
        }
      }

      let mergedPatterns = 0;
      let skippedPatterns = 0;
      const wonSupersededLinks = new Map<string, string | null>();

      const upsertStmt = this.db.prepare(
        `INSERT INTO patterns
         (id, domain, title, intent_signature, status, version, superseded_by,
          snippet_body, anti_pattern_body, rationale, provenance_json, created_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           domain = excluded.domain,
           title = excluded.title,
           intent_signature = excluded.intent_signature,
           status = excluded.status,
           version = excluded.version,
           superseded_by = NULL,
           snippet_body = excluded.snippet_body,
           anti_pattern_body = excluded.anti_pattern_body,
           rationale = excluded.rationale,
           provenance_json = excluded.provenance_json,
           updated_at = excluded.updated_at`,
      );

      for (const p of patterns) {
        const cur = this.getPatternById(p.id);
        const shouldWrite = !cur
          || p.version > cur.version
          || (p.version === cur.version && p.updatedAt > cur.updatedAt);
        if (shouldWrite) {
          upsertStmt.run(
            p.id,
            p.domain,
            p.title,
            p.intentSignature,
            p.status,
            p.version,
            p.snippetBody,
            p.antiPatternBody,
            p.rationale,
            JSON.stringify(p.provenance ?? {}),
            p.createdBy,
            p.updatedAt,
          );
          wonSupersededLinks.set(p.id, p.supersededBy ?? null);
          mergedPatterns += 1;
        } else {
          skippedPatterns += 1;
        }
      }

      const linkStmt = this.db.prepare('UPDATE patterns SET superseded_by = ? WHERE id = ?');
      for (const [pid, sup] of wonSupersededLinks) {
        if (sup) {
          if (!this.getPatternById(sup)) {
            throw new PatternStoreError(
              400,
              'PATTERN_SNAPSHOT_INVALID',
              `Pattern '${pid}' references missing supersededBy target '${sup}'.`,
            );
          }
          linkStmt.run(sup, pid);
        }
      }

      let insertedRevisions = 0;
      const revStmt = this.db.prepare(
        `INSERT OR IGNORE INTO pattern_revisions
         (revision_id, pattern_id, diff_summary, previous_status, next_status,
          previous_superseded_by, next_superseded_by, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const rev of revisions) {
        const res = revStmt.run(
          rev.revisionId,
          rev.patternId,
          rev.diffSummary,
          rev.previousStatus,
          rev.nextStatus,
          rev.previousSupersededBy,
          rev.nextSupersededBy,
          rev.actor,
          rev.createdAt,
        );
        insertedRevisions += res.changes;
      }

      let insertedReceipts = 0;
      const recStmt = this.db.prepare(
        `INSERT OR IGNORE INTO pattern_receipts
         (receipt_id, pattern_id, mod_id, source_hash, static_clean, game_session_id,
          debug_log_clean, portable, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const rec of receipts) {
        const res = recStmt.run(
          rec.receiptId,
          rec.patternId,
          rec.modId,
          rec.sourceHash,
          rec.staticClean ? 1 : 0,
          rec.gameSessionId,
          rec.debugLogClean ? 1 : 0,
          rec.portable ? 1 : 0,
          rec.verifiedAt,
        );
        insertedReceipts += res.changes;
      }

      let insertedMetrics = 0;
      const metStmt = this.db.prepare(
        `INSERT OR IGNORE INTO pattern_metrics
         (metric_id, pattern_id, pitfall_count, polling_timer_count, runtime_cost_ms, measured_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const met of metrics) {
        const res = metStmt.run(
          met.metricId,
          met.patternId,
          Math.trunc(met.pitfallCount),
          Math.trunc(met.pollingTimerCount),
          met.runtimeCostMs,
          met.measuredAt,
        );
        insertedMetrics += res.changes;
      }

      return {
        ok: true as const,
        mergedPatterns,
        skippedPatterns,
        insertedRevisions,
        insertedReceipts,
        insertedMetrics,
      };
    });

    return tx.immediate();
  }
}
