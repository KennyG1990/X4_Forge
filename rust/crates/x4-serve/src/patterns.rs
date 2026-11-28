use crate::db::{iso_utc_from_ms, now_ms, random_hex, ForgeDb};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub const PATTERN_SNAPSHOT_SCHEMA: &str = "x4forge.pattern-library.v1";

pub const VALID_DOMAINS: [&str; 6] = ["md", "aiscript", "lua", "xmlpatch", "wares", "jobs"];
pub const VALID_STATUSES: [&str; 5] = [
    "draft",
    "verified_static",
    "proven_in_game",
    "canonical",
    "superseded",
];

pub fn is_valid_domain(domain: &str) -> bool {
    VALID_DOMAINS.contains(&domain)
}

pub fn is_valid_status(status: &str) -> bool {
    VALID_STATUSES.contains(&status)
}

pub fn is_valid_pattern_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-' || *b == b'.')
}

pub fn status_rank(status: &str) -> i32 {
    match status {
        "canonical" => 0,
        "proven_in_game" => 1,
        "verified_static" => 2,
        "draft" => 3,
        "superseded" => 4,
        _ => 5,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortabilityCheck {
    pub portable: bool,
    pub violations: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatternRecord {
    pub id: String,
    pub domain: String,
    pub title: String,
    pub intent_signature: String,
    pub status: String,
    pub version: i64,
    pub superseded_by: Option<String>,
    pub snippet_body: String,
    pub anti_pattern_body: String,
    pub rationale: String,
    pub provenance: Value,
    pub created_by: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatternRevision {
    pub revision_id: String,
    pub pattern_id: String,
    pub diff_summary: String,
    pub previous_status: String,
    pub next_status: String,
    pub previous_superseded_by: Option<String>,
    pub next_superseded_by: Option<String>,
    pub actor: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatternReceipt {
    pub receipt_id: String,
    pub pattern_id: String,
    pub mod_id: String,
    pub source_hash: String,
    pub static_clean: bool,
    pub game_session_id: String,
    pub debug_log_clean: bool,
    pub portable: bool,
    pub verified_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatternMetric {
    pub metric_id: String,
    pub pattern_id: String,
    pub pitfall_count: i64,
    pub polling_timer_count: i64,
    pub runtime_cost_ms: f64,
    pub measured_at: String,
}

#[derive(Debug, Clone)]
pub struct RecordCandidateInput {
    pub id: String,
    pub domain: String,
    pub title: String,
    pub intent_signature: String,
    pub snippet_body: String,
    pub anti_pattern_body: String,
    pub rationale: String,
    pub provenance: Value,
    pub created_by: String,
    pub static_clean: bool,
    pub mod_id: String,
    pub allowed_mod_globals: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct RecordReceiptInput {
    pub pattern_id: String,
    pub mod_id: String,
    pub source_hash: String,
    pub static_clean: bool,
    pub game_session_id: String,
    pub debug_log_clean: bool,
    pub portable: bool,
    pub allowed_mod_globals: Vec<String>,
    pub metrics: Option<MetricInput>,
}

#[derive(Debug, Clone, Copy)]
pub struct MetricInput {
    pub pitfall_count: i64,
    pub polling_timer_count: i64,
    pub runtime_cost_ms: f64,
}

fn is_ident_boundary_byte(b: u8) -> bool {
    !(b.is_ascii_alphanumeric() || b == b'_')
}

fn contains_token_prefix(haystack_lower: &str, prefix_lower: &str) -> bool {
    if prefix_lower.is_empty() {
        return false;
    }
    let bytes = haystack_lower.as_bytes();
    let plen = prefix_lower.len();
    let mut start = 0usize;
    while let Some(rel) = haystack_lower[start..].find(prefix_lower) {
        let idx = start + rel;
        let left_ok = idx == 0 || is_ident_boundary_byte(bytes[idx - 1]);
        if left_ok {
            return true;
        }
        start = idx + plen.max(1);
        if start >= bytes.len() {
            break;
        }
    }
    false
}

fn has_windows_drive_path(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() < 3 {
        return false;
    }
    for i in 0..bytes.len() - 2 {
        if bytes[i].is_ascii_alphabetic()
            && bytes[i + 1] == b':'
            && (bytes[i + 2] == b'\\' || bytes[i + 2] == b'/')
            && (i == 0 || is_ident_boundary_byte(bytes[i - 1]))
        {
            return true;
        }
    }
    false
}

fn has_unix_home_path(text: &str) -> bool {
    for needle in ["/Users/", "/home/"] {
        let mut start = 0usize;
        let bytes = text.as_bytes();
        while let Some(rel) = text[start..].find(needle) {
            let idx = start + rel;
            if idx == 0 || is_ident_boundary_byte(bytes[idx - 1]) {
                return true;
            }
            start = idx + needle.len();
            if start >= bytes.len() {
                break;
            }
        }
    }
    false
}

fn normalize_allowed_token(raw: &str) -> String {
    let trimmed = raw.trim().to_ascii_lowercase();
    if let Some(rest) = trimmed.strip_prefix("global.$") {
        rest.to_string()
    } else if let Some(rest) = trimmed.strip_prefix("md.") {
        rest.to_string()
    } else if let Some(rest) = trimmed.strip_prefix('$') {
        rest.to_string()
    } else {
        trimmed
    }
}

pub fn check_pattern_portability(
    snippet_body: &str,
    mod_id: &str,
    allowed_mod_globals: &[String],
) -> PortabilityCheck {
    let mut violations = Vec::new();
    if has_windows_drive_path(snippet_body) || has_unix_home_path(snippet_body) {
        violations.push("snippet contains an absolute local filesystem path".to_string());
    }

    let allowed_norm: HashSet<String> = allowed_mod_globals
        .iter()
        .map(|s| normalize_allowed_token(s))
        .filter(|s| !s.is_empty())
        .collect();

    let lower = snippet_body.to_ascii_lowercase();
    let mut prefixes_to_check: Vec<String> = vec!["ailive".to_string()];
    let mod_norm = normalize_allowed_token(mod_id);
    if !mod_norm.is_empty() && mod_norm != "ailive" {
        prefixes_to_check.push(mod_norm);
    }

    for stem in prefixes_to_check {
        if allowed_norm.contains(&stem) {
            continue;
        }
        let candidates = [
            format!("${stem}"),
            format!("md.{stem}"),
            format!("global.${stem}"),
        ];
        if candidates.iter().any(|p| contains_token_prefix(&lower, p)) {
            let still_unexempt = !allowed_norm.iter().any(|a| a.starts_with(&stem));
            if still_unexempt {
                violations.push(format!(
                    "snippet references mod-private global/namespace '{stem}' not declared in allowedModGlobals"
                ));
            }
        }
    }

    PortabilityCheck {
        portable: violations.is_empty(),
        violations,
    }
}

pub fn init_pattern_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "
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
        ",
    )
    .map_err(|e| format!("Pattern library SQLite schema init error: {e}"))
}

fn builtin_seeds() -> Vec<PatternRecord> {
    let ts = "2026-07-11T00:00:00Z".to_string();
    vec![
        PatternRecord {
            id: "kill_capture_group".to_string(),
            domain: "md".to_string(),
            title: "Kill capture on a watched group".to_string(),
            intent_signature: "md.group.kill_listener".to_string(),
            status: "canonical".to_string(),
            version: 1,
            superseded_by: None,
            snippet_body: "<cue name=\"Watch_Setup\" namespace=\"this\"><conditions><event_game_started/></conditions><actions><add_to_group groupname=\"$Watched\" object=\"player.ship\"/></actions></cue><cue name=\"On_Group_Kill\" instantiate=\"true\" namespace=\"this\"><conditions><event_object_destroyed group=\"$Watched\"/></conditions><actions><debug_text text=\"A watched ship died\"/></actions></cue>".to_string(),
            anti_pattern_body: "check_all checking player.ship.exists with checkinterval polling".to_string(),
            rationale: "Watch a GROUP of ships and react when any of them is destroyed — the proven listener shape.".to_string(),
            provenance: json!({
                "provenMod": "DeadAir Dynamic Universe / x4_ai_influence (#66, in-game proven)",
                "file": "deadair_scripts (InfPatrolDestroyedListener pattern)",
                "note": "Group created with a BARE groupname; the listener references it BARE (child cues inherit the namespace). event_object_destroyed: object=destroyed, param=killer."
            }),
            created_by: "builtin".to_string(),
            updated_at: ts.clone(),
        },
        PatternRecord {
            id: "order_dispatch".to_string(),
            domain: "md".to_string(),
            title: "Dispatch an order to a ship".to_string(),
            intent_signature: "md.ship.create_order".to_string(),
            status: "canonical".to_string(),
            version: 1,
            superseded_by: None,
            snippet_body: "<cue name=\"Dispatch_Order\" namespace=\"this\"><conditions><event_cue_signalled cue=\"md.$$SCRIPTNAME$$.Watch_Setup\"/></conditions><actions><create_order object=\"$Ship\" id=\"'MoveWait'\"/></actions></cue>".to_string(),
            anti_pattern_body: "".to_string(),
            rationale: "Give an existing ship a real order (no spawning, no cheating) — the fleet-actuation primitive.".to_string(),
            provenance: json!({
                "provenMod": "DeadAir Scripts",
                "file": "deadair_scripts/aiscripts/order.move.recon.xml",
                "note": "create_order on an EXISTING ship; the order id must match an aiscript order. Fleets come from the JOB system, never from spawning."
            }),
            created_by: "builtin".to_string(),
            updated_at: ts.clone(),
        },
        PatternRecord {
            id: "station_shortage_read".to_string(),
            domain: "md".to_string(),
            title: "Station cargo shortage formula".to_string(),
            intent_signature: "md.economy.station_shortage".to_string(),
            status: "canonical".to_string(),
            version: 1,
            superseded_by: None,
            snippet_body: "<cue name=\"Read_Shortage\" namespace=\"this\"><conditions><event_game_started/></conditions><actions><set_value name=\"$Count\" exact=\"$Station.cargo.{$Ware}.count\"/><set_value name=\"$Target\" exact=\"$Station.cargo.{$Ware}.target\"/><set_value name=\"$Shortage\" exact=\"1.0f - ($Count / $Target)\"/></actions></cue>".to_string(),
            anti_pattern_body: "".to_string(),
            rationale: "Read a station's cargo vs target and compute shortage severity — the economy-read pattern.".to_string(),
            provenance: json!({
                "provenMod": "DeadAir Dynamic Universe",
                "file": "deadair_scripts/md/deadairdynamicuniverse.xml",
                "note": "The \"Fill\" engine: $station.cargo.{$ware}.count (current) vs .target (desired); shortage severity = 1 - count/target."
            }),
            created_by: "builtin".to_string(),
            updated_at: ts.clone(),
        },
        PatternRecord {
            id: "relation_eligibility".to_string(),
            domain: "md".to_string(),
            title: "Faction relation-change eligibility".to_string(),
            intent_signature: "md.diplomacy.relation_eligibility".to_string(),
            status: "canonical".to_string(),
            version: 1,
            superseded_by: None,
            snippet_body: "<cue name=\"Check_Eligibility\" namespace=\"this\"><conditions><event_game_started/></conditions><actions><set_value name=\"$BothActive\" exact=\"($FactionA.isactive) and ($FactionB.isactive)\"/><set_value name=\"$Bounded\" exact=\"($NewValue ge -25) and ($NewValue le 25)\"/><debug_text text=\"Eligible only if $BothActive and $Bounded\"/></actions></cue>".to_string(),
            anti_pattern_body: "".to_string(),
            rationale: "The legality checklist before ANY faction relation move — active, not excluded, bounded step.".to_string(),
            provenance: json!({
                "provenMod": "DeadAir Dynamic Wars",
                "file": "deadairdynamicwars/md/dynamicwardiplomacy.xml",
                "note": "A legal relation move: both factions isactive, neither in $ExcludedFactions, relation uivalue bounded +-25 (steps of +-5), cost-gated by player.money."
            }),
            created_by: "builtin".to_string(),
            updated_at: ts,
        },
    ]
}

fn read_pattern_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<PatternRecord> {
    let prov_raw: String = r.get(10)?;
    let provenance: Value = serde_json::from_str(&prov_raw).unwrap_or_else(|_| json!({}));
    Ok(PatternRecord {
        id: r.get(0)?,
        domain: r.get(1)?,
        title: r.get(2)?,
        intent_signature: r.get(3)?,
        status: r.get(4)?,
        version: r.get(5)?,
        superseded_by: r.get(6)?,
        snippet_body: r.get(7)?,
        anti_pattern_body: r.get(8)?,
        rationale: r.get(9)?,
        provenance,
        created_by: r.get(11)?,
        updated_at: r.get(12)?,
    })
}

fn get_pattern_conn(conn: &Connection, id: &str) -> Result<Option<PatternRecord>, String> {
    conn.query_row(
        "SELECT id, domain, title, intent_signature, status, version, superseded_by,
                snippet_body, anti_pattern_body, rationale, provenance_json, created_by, updated_at
         FROM patterns WHERE id = ?1",
        params![id],
        read_pattern_row,
    )
    .optional()
    .map_err(|e| format!("SQLite query pattern: {e}"))
}

fn latest_metric_conn(conn: &Connection, pattern_id: &str) -> Result<Option<PatternMetric>, String> {
    conn.query_row(
        "SELECT metric_id, pattern_id, pitfall_count, polling_timer_count, runtime_cost_ms, measured_at
         FROM pattern_metrics WHERE pattern_id = ?1 ORDER BY rowid DESC LIMIT 1",
        params![pattern_id],
        |r| {
            Ok(PatternMetric {
                metric_id: r.get(0)?,
                pattern_id: r.get(1)?,
                pitfall_count: r.get(2)?,
                polling_timer_count: r.get(3)?,
                runtime_cost_ms: r.get(4)?,
                measured_at: r.get(5)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("SQLite latest metric: {e}"))
}

fn latest_receipt_conn(conn: &Connection, pattern_id: &str) -> Result<Option<PatternReceipt>, String> {
    conn.query_row(
        "SELECT receipt_id, pattern_id, mod_id, source_hash, static_clean, game_session_id,
                debug_log_clean, portable, verified_at
         FROM pattern_receipts WHERE pattern_id = ?1 ORDER BY rowid DESC LIMIT 1",
        params![pattern_id],
        |r| {
            let static_clean: i64 = r.get(4)?;
            let debug_log_clean: i64 = r.get(6)?;
            let portable: i64 = r.get(7)?;
            Ok(PatternReceipt {
                receipt_id: r.get(0)?,
                pattern_id: r.get(1)?,
                mod_id: r.get(2)?,
                source_hash: r.get(3)?,
                static_clean: static_clean != 0,
                game_session_id: r.get(5)?,
                debug_log_clean: debug_log_clean != 0,
                portable: portable != 0,
                verified_at: r.get(8)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("SQLite latest receipt: {e}"))
}

fn is_strict_metric_win(candidate: MetricInput, incumbent: &PatternMetric) -> bool {
    let no_regression = candidate.pitfall_count <= incumbent.pitfall_count
        && candidate.polling_timer_count <= incumbent.polling_timer_count
        && candidate.runtime_cost_ms <= incumbent.runtime_cost_ms + 1e-9;
    let strict_improvement = candidate.pitfall_count < incumbent.pitfall_count
        || candidate.polling_timer_count < incumbent.polling_timer_count
        || candidate.runtime_cost_ms + 1e-9 < incumbent.runtime_cost_ms;
    no_regression && strict_improvement
}

fn new_gen_id(prefix: &str) -> String {
    let hex = random_hex(6).unwrap_or_else(|_| format!("{:x}", now_ms()));
    format!("{prefix}_{hex}")
}

impl ForgeDb {
    pub fn seed_builtin_patterns(&self) -> Result<(), String> {
        for seed in builtin_seeds() {
            let prov_json = serde_json::to_string(&seed.provenance).unwrap_or_else(|_| "{}".into());
            self.conn
                .execute(
                    "INSERT OR IGNORE INTO patterns
                     (id, domain, title, intent_signature, status, version, superseded_by,
                      snippet_body, anti_pattern_body, rationale, provenance_json, created_by, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                    params![
                        seed.id,
                        seed.domain,
                        seed.title,
                        seed.intent_signature,
                        seed.status,
                        seed.version,
                        seed.superseded_by,
                        seed.snippet_body,
                        seed.anti_pattern_body,
                        seed.rationale,
                        prov_json,
                        seed.created_by,
                        seed.updated_at,
                    ],
                )
                .map_err(|e| format!("Seed pattern '{}' failed: {e}", seed.id))?;
        }
        Ok(())
    }

    pub fn search_patterns(
        &self,
        domain: Option<&str>,
        status: Option<&str>,
        query: Option<&str>,
        include_superseded: bool,
        id: Option<&str>,
    ) -> Result<Value, (u16, &'static str, String)> {
        if let Some(d) = domain {
            if !is_valid_domain(d) {
                return Err((
                    400,
                    "PATTERN_INVALID_DOMAIN",
                    format!("Unsupported pattern domain '{d}'."),
                ));
            }
        }
        if let Some(s) = status {
            if !is_valid_status(s) {
                return Err((
                    400,
                    "PATTERN_INVALID_STATUS",
                    format!("Unsupported pattern status '{s}'."),
                ));
            }
        }

        if let Some(pid) = id.map(str::trim).filter(|s| !s.is_empty()) {
            let pat = get_pattern_conn(&self.conn, pid)
                .map_err(|e| (500, "SQLITE_ERROR", e))?;
            let Some(pattern) = pat else {
                return Err((
                    404,
                    "PATTERN_NOT_FOUND",
                    format!("Pattern '{pid}' not found."),
                ));
            };
            let latest_receipt = latest_receipt_conn(&self.conn, pid)
                .map_err(|e| (500, "SQLITE_ERROR", e))?;
            let latest_metric = latest_metric_conn(&self.conn, pid)
                .map_err(|e| (500, "SQLITE_ERROR", e))?;

            let mut rev_stmt = self
                .conn
                .prepare(
                    "SELECT revision_id, pattern_id, diff_summary, previous_status, next_status,
                            previous_superseded_by, next_superseded_by, actor, created_at
                     FROM pattern_revisions WHERE pattern_id = ?1 ORDER BY rowid DESC",
                )
                .map_err(|e| (500, "SQLITE_ERROR", e.to_string()))?;
            let revisions: Vec<PatternRevision> = rev_stmt
                .query_map(params![pid], |r| {
                    Ok(PatternRevision {
                        revision_id: r.get(0)?,
                        pattern_id: r.get(1)?,
                        diff_summary: r.get(2)?,
                        previous_status: r.get(3)?,
                        next_status: r.get(4)?,
                        previous_superseded_by: r.get(5)?,
                        next_superseded_by: r.get(6)?,
                        actor: r.get(7)?,
                        created_at: r.get(8)?,
                    })
                })
                .map_err(|e| (500, "SQLITE_ERROR", e.to_string()))?
                .filter_map(Result::ok)
                .collect();

            let mut rec_stmt = self
                .conn
                .prepare(
                    "SELECT receipt_id, pattern_id, mod_id, source_hash, static_clean, game_session_id,
                            debug_log_clean, portable, verified_at
                     FROM pattern_receipts WHERE pattern_id = ?1 ORDER BY rowid DESC",
                )
                .map_err(|e| (500, "SQLITE_ERROR", e.to_string()))?;
            let receipts: Vec<PatternReceipt> = rec_stmt
                .query_map(params![pid], |r| {
                    let sc: i64 = r.get(4)?;
                    let dl: i64 = r.get(6)?;
                    let pt: i64 = r.get(7)?;
                    Ok(PatternReceipt {
                        receipt_id: r.get(0)?,
                        pattern_id: r.get(1)?,
                        mod_id: r.get(2)?,
                        source_hash: r.get(3)?,
                        static_clean: sc != 0,
                        game_session_id: r.get(5)?,
                        debug_log_clean: dl != 0,
                        portable: pt != 0,
                        verified_at: r.get(8)?,
                    })
                })
                .map_err(|e| (500, "SQLITE_ERROR", e.to_string()))?
                .filter_map(Result::ok)
                .collect();

            let mut met_stmt = self
                .conn
                .prepare(
                    "SELECT metric_id, pattern_id, pitfall_count, polling_timer_count, runtime_cost_ms, measured_at
                     FROM pattern_metrics WHERE pattern_id = ?1 ORDER BY rowid DESC",
                )
                .map_err(|e| (500, "SQLITE_ERROR", e.to_string()))?;
            let metrics: Vec<PatternMetric> = met_stmt
                .query_map(params![pid], |r| {
                    Ok(PatternMetric {
                        metric_id: r.get(0)?,
                        pattern_id: r.get(1)?,
                        pitfall_count: r.get(2)?,
                        polling_timer_count: r.get(3)?,
                        runtime_cost_ms: r.get(4)?,
                        measured_at: r.get(5)?,
                    })
                })
                .map_err(|e| (500, "SQLITE_ERROR", e.to_string()))?
                .filter_map(Result::ok)
                .collect();

            return Ok(json!({
                "ok": true,
                "count": 1,
                "pattern": pattern,
                "latestReceipt": latest_receipt,
                "latestMetric": latest_metric,
                "revisions": revisions,
                "receipts": receipts,
                "metrics": metrics,
                "patterns": [pattern],
            }));
        }

        let mut stmt = self
            .conn
            .prepare(
                "SELECT id, domain, title, intent_signature, status, version, superseded_by,
                        snippet_body, anti_pattern_body, rationale, provenance_json, created_by, updated_at
                 FROM patterns",
            )
            .map_err(|e| (500, "SQLITE_ERROR", e.to_string()))?;
        let mut all: Vec<PatternRecord> = stmt
            .query_map([], read_pattern_row)
            .map_err(|e| (500, "SQLITE_ERROR", e.to_string()))?
            .filter_map(Result::ok)
            .collect();

        let q_lower = query
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());

        all.retain(|p| {
            if let Some(d) = domain {
                if p.domain != d {
                    return false;
                }
            }
            if let Some(s) = status {
                if p.status != s {
                    return false;
                }
            } else if !include_superseded && p.status == "superseded" {
                return false;
            }
            if let Some(ref ql) = q_lower {
                let prov_str = serde_json::to_string(&p.provenance)
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                let hits = p.id.to_ascii_lowercase().contains(ql)
                    || p.title.to_ascii_lowercase().contains(ql)
                    || p.intent_signature.to_ascii_lowercase().contains(ql)
                    || p.snippet_body.to_ascii_lowercase().contains(ql)
                    || p.rationale.to_ascii_lowercase().contains(ql)
                    || prov_str.contains(ql);
                if !hits {
                    return false;
                }
            }
            true
        });

        all.sort_by(|a, b| {
            status_rank(&a.status)
                .cmp(&status_rank(&b.status))
                .then_with(|| a.domain.cmp(&b.domain))
                .then_with(|| a.id.cmp(&b.id))
        });

        let mut enriched = Vec::with_capacity(all.len());
        for p in &all {
            let lr = latest_receipt_conn(&self.conn, &p.id)
                .map_err(|e| (500, "SQLITE_ERROR", e))?;
            let lm = latest_metric_conn(&self.conn, &p.id)
                .map_err(|e| (500, "SQLITE_ERROR", e))?;
            let mut val = serde_json::to_value(p).unwrap_or_else(|_| json!({}));
            if let Some(obj) = val.as_object_mut() {
                obj.insert("latestReceipt".to_string(), json!(lr));
                obj.insert("latestMetric".to_string(), json!(lm));
            }
            enriched.push(val);
        }

        Ok(json!({
            "ok": true,
            "count": all.len(),
            "patterns": enriched,
        }))
    }

    pub fn record_pattern_candidate(
        &mut self,
        input: RecordCandidateInput,
        actor: &str,
    ) -> Result<Value, (u16, &'static str, String)> {
        let id = input.id.trim().to_string();
        if !is_valid_pattern_id(&id) {
            return Err((
                400,
                "PATTERN_INVALID_INPUT",
                "Pattern id must be 1..=128 ASCII chars [a-zA-Z0-9_.-].".to_string(),
            ));
        }
        let domain = input.domain.trim().to_ascii_lowercase();
        if !is_valid_domain(&domain) {
            return Err((
                400,
                "PATTERN_INVALID_DOMAIN",
                format!("Unsupported pattern domain '{}'.", input.domain),
            ));
        }
        let title = input.title.trim().to_string();
        let intent_signature = input.intent_signature.trim().to_string();
        let snippet_body = input.snippet_body.trim().to_string();
        if title.is_empty() || intent_signature.is_empty() || snippet_body.is_empty() {
            return Err((
                400,
                "PATTERN_INVALID_INPUT",
                "Non-empty 'title', 'intentSignature', and 'snippetBody' are required.".to_string(),
            ));
        }

        let portability = check_pattern_portability(
            &snippet_body,
            input.mod_id.trim(),
            &input.allowed_mod_globals,
        );
        let now = iso_utc_from_ms(now_ms());
        let created_by = if input.created_by.trim().is_empty() {
            actor.to_string()
        } else {
            input.created_by.trim().to_string()
        };
        let prov_json = serde_json::to_string(&input.provenance).unwrap_or_else(|_| "{}".into());

        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| (500, "SQLITE_ERROR", format!("Begin tx: {e}")))?;

        let existing = get_pattern_conn(&tx, &id).map_err(|e| (500, "SQLITE_ERROR", e))?;
        let (next_status, prev_status, version, diff_summary) = match existing {
            Some(cur) => {
                if cur.status == "canonical" || cur.status == "superseded" {
                    return Err((
                        409,
                        "PATTERN_IMMUTABLE_STATUS",
                        format!(
                            "Pattern '{}' is '{}' and cannot be silently overwritten; create a new candidate id instead.",
                            cur.id, cur.status
                        ),
                    ));
                }
                let next_s = if cur.status == "draft" && input.static_clean {
                    "verified_static".to_string()
                } else {
                    cur.status.clone()
                };
                let next_ver = cur.version + 1;
                tx.execute(
                    "UPDATE patterns
                     SET domain = ?2, title = ?3, intent_signature = ?4, status = ?5, version = ?6,
                         snippet_body = ?7, anti_pattern_body = ?8, rationale = ?9,
                         provenance_json = ?10, updated_at = ?11
                     WHERE id = ?1",
                    params![
                        id,
                        domain,
                        title,
                        intent_signature,
                        next_s,
                        next_ver,
                        snippet_body,
                        input.anti_pattern_body.trim(),
                        input.rationale.trim(),
                        prov_json,
                        now,
                    ],
                )
                .map_err(|e| (500, "SQLITE_ERROR", format!("Update pattern: {e}")))?;
                (next_s, cur.status, next_ver, format!("update candidate v{next_ver}"))
            }
            None => {
                let next_s = if input.static_clean {
                    "verified_static".to_string()
                } else {
                    "draft".to_string()
                };
                tx.execute(
                    "INSERT INTO patterns
                     (id, domain, title, intent_signature, status, version, superseded_by,
                      snippet_body, anti_pattern_body, rationale, provenance_json, created_by, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, 1, NULL, ?6, ?7, ?8, ?9, ?10, ?11)",
                    params![
                        id,
                        domain,
                        title,
                        intent_signature,
                        next_s,
                        snippet_body,
                        input.anti_pattern_body.trim(),
                        input.rationale.trim(),
                        prov_json,
                        created_by,
                        now,
                    ],
                )
                .map_err(|e| (500, "SQLITE_ERROR", format!("Insert pattern: {e}")))?;
                (next_s, "none".to_string(), 1, "create candidate v1".to_string())
            }
        };

        let rev_id = new_gen_id("rev");
        tx.execute(
            "INSERT INTO pattern_revisions
             (revision_id, pattern_id, diff_summary, previous_status, next_status,
              previous_superseded_by, next_superseded_by, actor, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, ?6, ?7)",
            params![rev_id, id, diff_summary, prev_status, next_status, actor, now],
        )
        .map_err(|e| (500, "SQLITE_ERROR", format!("Insert revision: {e}")))?;

        let saved = get_pattern_conn(&tx, &id)
            .map_err(|e| (500, "SQLITE_ERROR", e))?
            .ok_or_else(|| (500, "SQLITE_ERROR", "Saved pattern vanished".to_string()))?;
        tx.commit()
            .map_err(|e| (500, "SQLITE_ERROR", format!("Commit tx: {e}")))?;

        Ok(json!({
            "ok": true,
            "version": version,
            "pattern": saved,
            "portability": portability,
            "revision": {
                "revisionId": rev_id,
                "patternId": id,
                "diffSummary": diff_summary,
                "previousStatus": prev_status,
                "nextStatus": next_status,
                "actor": actor,
                "createdAt": now,
            }
        }))
    }

    pub fn record_pattern_receipt(
        &mut self,
        input: RecordReceiptInput,
        actor: &str,
    ) -> Result<Value, (u16, &'static str, String)> {
        let pid = input.pattern_id.trim().to_string();
        if pid.is_empty() {
            return Err((400, "PATTERN_INVALID_INPUT", "Missing 'patternId'.".to_string()));
        }
        let mod_id = input.mod_id.trim().to_string();
        let source_hash = input.source_hash.trim().to_string();
        if mod_id.is_empty() || source_hash.is_empty() {
            return Err((
                400,
                "PATTERN_INVALID_INPUT",
                "Non-empty 'modId' and 'sourceHash' are required.".to_string(),
            ));
        }

        let now = iso_utc_from_ms(now_ms());
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| (500, "SQLITE_ERROR", format!("Begin tx: {e}")))?;

        let cur = get_pattern_conn(&tx, &pid)
            .map_err(|e| (500, "SQLITE_ERROR", e))?
            .ok_or_else(|| (404, "PATTERN_NOT_FOUND", format!("Pattern '{pid}' not found.")))?;
        if cur.status == "superseded" {
            return Err((
                409,
                "PATTERN_SUPERSEDED",
                format!("Pattern '{pid}' is already superseded; revert before re-promoting."),
            ));
        }

        let scan = check_pattern_portability(&cur.snippet_body, &mod_id, &input.allowed_mod_globals);
        let effective_portable = input.portable && scan.portable;

        let rec_id = new_gen_id("rcpt");
        let gs = input.game_session_id.trim().to_string();
        tx.execute(
            "INSERT INTO pattern_receipts
             (receipt_id, pattern_id, mod_id, source_hash, static_clean, game_session_id,
              debug_log_clean, portable, verified_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                rec_id,
                pid,
                mod_id,
                source_hash,
                if input.static_clean { 1i64 } else { 0i64 },
                gs,
                if input.debug_log_clean { 1i64 } else { 0i64 },
                if effective_portable { 1i64 } else { 0i64 },
                now,
            ],
        )
        .map_err(|e| (500, "SQLITE_ERROR", format!("Insert receipt: {e}")))?;

        let mut inserted_metric: Option<PatternMetric> = None;
        if let Some(m) = input.metrics {
            let mid = new_gen_id("met");
            tx.execute(
                "INSERT INTO pattern_metrics
                 (metric_id, pattern_id, pitfall_count, polling_timer_count, runtime_cost_ms, measured_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    mid,
                    pid,
                    m.pitfall_count,
                    m.polling_timer_count,
                    m.runtime_cost_ms,
                    now
                ],
            )
            .map_err(|e| (500, "SQLITE_ERROR", format!("Insert metric: {e}")))?;
            inserted_metric = Some(PatternMetric {
                metric_id: mid,
                pattern_id: pid.clone(),
                pitfall_count: m.pitfall_count,
                polling_timer_count: m.polling_timer_count,
                runtime_cost_ms: m.runtime_cost_ms,
                measured_at: now.clone(),
            });
        }

        let latest_metric = match inserted_metric {
            Some(ref m) => Some(MetricInput {
                pitfall_count: m.pitfall_count,
                polling_timer_count: m.polling_timer_count,
                runtime_cost_ms: m.runtime_cost_ms,
            }),
            None => latest_metric_conn(&tx, &pid)
                .map_err(|e| (500, "SQLITE_ERROR", e))?
                .map(|m| MetricInput {
                    pitfall_count: m.pitfall_count,
                    polling_timer_count: m.polling_timer_count,
                    runtime_cost_ms: m.runtime_cost_ms,
                }),
        };

        let mut blocked_reasons: Vec<String> = Vec::new();
        if !input.static_clean {
            blocked_reasons.push("staticClean is false".to_string());
        }
        if gs.is_empty() {
            blocked_reasons.push("gameSessionId is empty".to_string());
        }
        if !input.debug_log_clean {
            blocked_reasons.push("debugLogClean is false".to_string());
        }
        if !input.portable {
            blocked_reasons.push("caller flagged receipt portable=false".to_string());
        }
        for v in &scan.violations {
            blocked_reasons.push(v.clone());
        }

        let tier1_ok = input.static_clean;
        let tier2_ok = tier1_ok && !gs.is_empty() && input.debug_log_clean && effective_portable;

        let mut target_status = cur.status.clone();
        let mut superseded_ids: Vec<String> = Vec::new();

        if tier2_ok {
            if cur.status == "canonical" {
                target_status = "canonical".to_string();
            } else {
                // Find any existing canonical incumbent(s) on same domain + intent_signature
                let mut inc_stmt = tx
                    .prepare(
                        "SELECT id, domain, title, intent_signature, status, version, superseded_by,
                                snippet_body, anti_pattern_body, rationale, provenance_json, created_by, updated_at
                         FROM patterns
                         WHERE domain = ?1 AND intent_signature = ?2 AND status = 'canonical' AND id != ?3",
                    )
                    .map_err(|e| (500, "SQLITE_ERROR", e.to_string()))?;
                let incumbents: Vec<PatternRecord> = inc_stmt
                    .query_map(params![cur.domain, cur.intent_signature, cur.id], read_pattern_row)
                    .map_err(|e| (500, "SQLITE_ERROR", e.to_string()))?
                    .filter_map(Result::ok)
                    .collect();

                if incumbents.is_empty() {
                    target_status = "canonical".to_string();
                } else {
                    let mut can_supersede = false;
                    if let Some(cand_m) = latest_metric {
                        let mut all_beaten = true;
                        for inc in &incumbents {
                            let inc_m = latest_metric_conn(&tx, &inc.id)
                                .map_err(|e| (500, "SQLITE_ERROR", e))?;
                            match inc_m {
                                Some(ref im) => {
                                    if !is_strict_metric_win(cand_m, im) {
                                        all_beaten = false;
                                        blocked_reasons.push(format!(
                                            "metrics did not strictly improve over canonical incumbent '{}' without regression",
                                            inc.id
                                        ));
                                    }
                                }
                                None => {
                                    if cand_m.pitfall_count > 0 {
                                        all_beaten = false;
                                        blocked_reasons.push(format!(
                                            "candidate pitfallCount ({}) > 0 cannot supersede baseline incumbent '{}'",
                                            cand_m.pitfall_count, inc.id
                                        ));
                                    }
                                }
                            }
                        }
                        can_supersede = all_beaten;
                    } else {
                        blocked_reasons.push(
                            "metrics required to supersede existing canonical incumbent".to_string(),
                        );
                    }

                    if can_supersede {
                        target_status = "canonical".to_string();
                        for inc in incumbents {
                            tx.execute(
                                "UPDATE patterns SET status = 'superseded', superseded_by = ?2, updated_at = ?3 WHERE id = ?1",
                                params![inc.id, cur.id, now],
                            )
                            .map_err(|e| (500, "SQLITE_ERROR", format!("Supersede incumbent: {e}")))?;
                            let irev = new_gen_id("rev");
                            tx.execute(
                                "INSERT INTO pattern_revisions
                                 (revision_id, pattern_id, diff_summary, previous_status, next_status,
                                  previous_superseded_by, next_superseded_by, actor, created_at)
                                 VALUES (?1, ?2, ?3, 'canonical', 'superseded', NULL, ?4, ?5, ?6)",
                                params![
                                    irev,
                                    inc.id,
                                    format!("superseded by canonical pattern '{}'", cur.id),
                                    cur.id,
                                    actor,
                                    now
                                ],
                            )
                            .map_err(|e| (500, "SQLITE_ERROR", format!("Insert incumbent revision: {e}")))?;
                            superseded_ids.push(inc.id);
                        }
                    } else if status_rank("proven_in_game") < status_rank(&cur.status) {
                        target_status = "proven_in_game".to_string();
                    }
                }
            }
        } else if tier1_ok && status_rank("verified_static") < status_rank(&cur.status) {
            target_status = "verified_static".to_string();
        }

        if target_status != cur.status {
            tx.execute(
                "UPDATE patterns SET status = ?2, superseded_by = NULL, updated_at = ?3 WHERE id = ?1",
                params![cur.id, target_status, now],
            )
            .map_err(|e| (500, "SQLITE_ERROR", format!("Update promoted status: {e}")))?;
            let crev = new_gen_id("rev");
            tx.execute(
                "INSERT INTO pattern_revisions
                 (revision_id, pattern_id, diff_summary, previous_status, next_status,
                  previous_superseded_by, next_superseded_by, actor, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?8)",
                params![
                    crev,
                    cur.id,
                    format!("auto-promote {} -> {} (receipt {})", cur.status, target_status, rec_id),
                    cur.status,
                    target_status,
                    cur.superseded_by,
                    actor,
                    now
                ],
            )
            .map_err(|e| (500, "SQLITE_ERROR", format!("Insert promotion revision: {e}")))?;
        }

        let saved = get_pattern_conn(&tx, &cur.id)
            .map_err(|e| (500, "SQLITE_ERROR", e))?
            .ok_or_else(|| (500, "SQLITE_ERROR", "Pattern vanished after promotion".to_string()))?;
        tx.commit()
            .map_err(|e| (500, "SQLITE_ERROR", format!("Commit receipt tx: {e}")))?;

        Ok(json!({
            "ok": true,
            "pattern": saved,
            "receipt": {
                "receiptId": rec_id,
                "patternId": cur.id,
                "modId": mod_id,
                "sourceHash": source_hash,
                "staticClean": input.static_clean,
                "gameSessionId": gs,
                "debugLogClean": input.debug_log_clean,
                "portable": effective_portable,
                "verifiedAt": now,
            },
            "metric": inserted_metric,
            "portability": scan,
            "promotedFrom": cur.status,
            "promotedTo": target_status,
            "supersededPatternIds": superseded_ids,
            "promotionBlockedReasons": blocked_reasons,
        }))
    }

    pub fn revert_pattern_promotion(
        &mut self,
        pattern_id: &str,
        actor: &str,
        reason: &str,
    ) -> Result<Value, (u16, &'static str, String)> {
        let pid = pattern_id.trim();
        if pid.is_empty() {
            return Err((400, "PATTERN_INVALID_INPUT", "Missing 'patternId'.".to_string()));
        }

        let now = iso_utc_from_ms(now_ms());
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| (500, "SQLITE_ERROR", format!("Begin revert tx: {e}")))?;

        let cur = get_pattern_conn(&tx, pid)
            .map_err(|e| (500, "SQLITE_ERROR", e))?
            .ok_or_else(|| (404, "PATTERN_NOT_FOUND", format!("Pattern '{pid}' not found.")))?;

        let latest_promo: Option<PatternRevision> = tx
            .query_row(
                "SELECT revision_id, pattern_id, diff_summary, previous_status, next_status,
                        previous_superseded_by, next_superseded_by, actor, created_at
                 FROM pattern_revisions
                 WHERE pattern_id = ?1
                   AND previous_status != next_status
                   AND previous_status != 'none'
                   AND diff_summary NOT LIKE 'revert:%'
                 ORDER BY rowid DESC LIMIT 1",
                params![pid],
                |r| {
                    Ok(PatternRevision {
                        revision_id: r.get(0)?,
                        pattern_id: r.get(1)?,
                        diff_summary: r.get(2)?,
                        previous_status: r.get(3)?,
                        next_status: r.get(4)?,
                        previous_superseded_by: r.get(5)?,
                        next_superseded_by: r.get(6)?,
                        actor: r.get(7)?,
                        created_at: r.get(8)?,
                    })
                },
            )
            .optional()
            .map_err(|e| (500, "SQLITE_ERROR", format!("Lookup promotion revision: {e}")))?;

        let Some(promo) = latest_promo else {
            return Err((
                400,
                "PATTERN_NOT_REVERTIBLE",
                format!("Pattern '{pid}' has no prior promotion transition to revert."),
            ));
        };

        tx.execute(
            "UPDATE patterns SET status = ?2, superseded_by = ?3, updated_at = ?4 WHERE id = ?1",
            params![pid, promo.previous_status, promo.previous_superseded_by, now],
        )
        .map_err(|e| (500, "SQLITE_ERROR", format!("Revert pattern status: {e}")))?;

        let rev_id = new_gen_id("rev");
        let reason_note = if reason.trim().is_empty() {
            "operator rollback"
        } else {
            reason.trim()
        };
        let summary = format!(
            "revert: {} -> {} ({reason_note})",
            cur.status, promo.previous_status
        );
        tx.execute(
            "INSERT INTO pattern_revisions
             (revision_id, pattern_id, diff_summary, previous_status, next_status,
              previous_superseded_by, next_superseded_by, actor, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                rev_id,
                pid,
                summary,
                cur.status,
                promo.previous_status,
                cur.superseded_by,
                promo.previous_superseded_by,
                actor,
                now
            ],
        )
        .map_err(|e| (500, "SQLITE_ERROR", format!("Insert revert revision: {e}")))?;

        let superseded_incumbents: Vec<String> = {
            let mut sup_stmt = tx
                .prepare("SELECT id FROM patterns WHERE superseded_by = ?1")
                .map_err(|e| (500, "SQLITE_ERROR", e.to_string()))?;
            let rows = sup_stmt
                .query_map(params![pid], |r| r.get(0))
                .map_err(|e| (500, "SQLITE_ERROR", e.to_string()))?
                .filter_map(Result::ok)
                .collect();
            rows
        };

        let mut restored_ids: Vec<String> = Vec::new();
        for inc_id in superseded_incumbents {
            tx.execute(
                "UPDATE patterns SET status = 'canonical', superseded_by = NULL, updated_at = ?2 WHERE id = ?1",
                params![inc_id, now],
            )
            .map_err(|e| (500, "SQLITE_ERROR", format!("Restore incumbent: {e}")))?;
            let irev = new_gen_id("rev");
            tx.execute(
                "INSERT INTO pattern_revisions
                 (revision_id, pattern_id, diff_summary, previous_status, next_status,
                  previous_superseded_by, next_superseded_by, actor, created_at)
                 VALUES (?1, ?2, ?3, 'superseded', 'canonical', ?4, NULL, ?5, ?6)",
                params![
                    irev,
                    inc_id,
                    format!("revert: restored to canonical after '{pid}' rollback"),
                    pid,
                    actor,
                    now
                ],
            )
            .map_err(|e| (500, "SQLITE_ERROR", format!("Insert restored incumbent rev: {e}")))?;
            restored_ids.push(inc_id);
        }

        let updated = get_pattern_conn(&tx, pid)
            .map_err(|e| (500, "SQLITE_ERROR", e))?
            .ok_or_else(|| (500, "SQLITE_ERROR", "Reverted pattern vanished".to_string()))?;
        tx.commit()
            .map_err(|e| (500, "SQLITE_ERROR", format!("Commit revert tx: {e}")))?;

        Ok(json!({
            "ok": true,
            "pattern": updated,
            "restoredIncumbentIds": restored_ids,
            "revision": {
                "revisionId": rev_id,
                "patternId": pid,
                "diffSummary": summary,
                "previousStatus": cur.status,
                "nextStatus": promo.previous_status,
                "actor": actor,
                "createdAt": now,
            }
        }))
    }

    pub fn export_patterns_snapshot(&self) -> Result<Value, String> {
        let mut p_stmt = self
            .conn
            .prepare(
                "SELECT id, domain, title, intent_signature, status, version, superseded_by,
                        snippet_body, anti_pattern_body, rationale, provenance_json, created_by, updated_at
                 FROM patterns ORDER BY id ASC",
            )
            .map_err(|e| format!("Export patterns: {e}"))?;
        let patterns: Vec<PatternRecord> = p_stmt
            .query_map([], read_pattern_row)
            .map_err(|e| format!("Export patterns map: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Export patterns row: {e}"))?;

        let mut r_stmt = self
            .conn
            .prepare(
                "SELECT revision_id, pattern_id, diff_summary, previous_status, next_status,
                        previous_superseded_by, next_superseded_by, actor, created_at
                 FROM pattern_revisions ORDER BY revision_id ASC",
            )
            .map_err(|e| format!("Export revisions: {e}"))?;
        let revisions: Vec<PatternRevision> = r_stmt
            .query_map([], |r| {
                Ok(PatternRevision {
                    revision_id: r.get(0)?,
                    pattern_id: r.get(1)?,
                    diff_summary: r.get(2)?,
                    previous_status: r.get(3)?,
                    next_status: r.get(4)?,
                    previous_superseded_by: r.get(5)?,
                    next_superseded_by: r.get(6)?,
                    actor: r.get(7)?,
                    created_at: r.get(8)?,
                })
            })
            .map_err(|e| format!("Export revisions map: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Export revisions row: {e}"))?;

        let mut rec_stmt = self
            .conn
            .prepare(
                "SELECT receipt_id, pattern_id, mod_id, source_hash, static_clean, game_session_id,
                        debug_log_clean, portable, verified_at
                 FROM pattern_receipts ORDER BY receipt_id ASC",
            )
            .map_err(|e| format!("Export receipts: {e}"))?;
        let receipts: Vec<PatternReceipt> = rec_stmt
            .query_map([], |r| {
                let sc: i64 = r.get(4)?;
                let dl: i64 = r.get(6)?;
                let pt: i64 = r.get(7)?;
                Ok(PatternReceipt {
                    receipt_id: r.get(0)?,
                    pattern_id: r.get(1)?,
                    mod_id: r.get(2)?,
                    source_hash: r.get(3)?,
                    static_clean: sc != 0,
                    game_session_id: r.get(5)?,
                    debug_log_clean: dl != 0,
                    portable: pt != 0,
                    verified_at: r.get(8)?,
                })
            })
            .map_err(|e| format!("Export receipts map: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Export receipts row: {e}"))?;

        let mut m_stmt = self
            .conn
            .prepare(
                "SELECT metric_id, pattern_id, pitfall_count, polling_timer_count, runtime_cost_ms, measured_at
                 FROM pattern_metrics ORDER BY metric_id ASC",
            )
            .map_err(|e| format!("Export metrics: {e}"))?;
        let metrics: Vec<PatternMetric> = m_stmt
            .query_map([], |r| {
                Ok(PatternMetric {
                    metric_id: r.get(0)?,
                    pattern_id: r.get(1)?,
                    pitfall_count: r.get(2)?,
                    polling_timer_count: r.get(3)?,
                    runtime_cost_ms: r.get(4)?,
                    measured_at: r.get(5)?,
                })
            })
            .map_err(|e| format!("Export metrics map: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Export metrics row: {e}"))?;

        Ok(json!({
            "schemaVersion": PATTERN_SNAPSHOT_SCHEMA,
            "exportedAt": iso_utc_from_ms(now_ms()),
            "patterns": patterns,
            "revisions": revisions,
            "receipts": receipts,
            "metrics": metrics,
        }))
    }

    pub fn import_patterns_snapshot(
        &mut self,
        snapshot: &Value,
        _actor: &str,
    ) -> Result<Value, (u16, &'static str, String)> {
        let Some(obj) = snapshot.as_object() else {
            return Err((400, "PATTERN_INVALID_SNAPSHOT", "Snapshot must be a JSON object.".to_string()));
        };
        let schema = obj
            .get("schemaVersion")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if schema != PATTERN_SNAPSHOT_SCHEMA {
            return Err((
                400,
                "PATTERN_INVALID_SNAPSHOT_SCHEMA",
                format!("Expected schemaVersion '{PATTERN_SNAPSHOT_SCHEMA}', got '{schema}'."),
            ));
        }

        let patterns_val = obj.get("patterns").cloned().unwrap_or_else(|| json!([]));
        let patterns: Vec<PatternRecord> = serde_json::from_value(patterns_val).map_err(|e| {
            (400, "PATTERN_INVALID_SNAPSHOT", format!("Invalid 'patterns' array: {e}"))
        })?;
        let revisions: Vec<PatternRevision> = serde_json::from_value(
            obj.get("revisions").cloned().unwrap_or_else(|| json!([])),
        )
        .map_err(|e| (400, "PATTERN_INVALID_SNAPSHOT", format!("Invalid 'revisions' array: {e}")))?;
        let receipts: Vec<PatternReceipt> = serde_json::from_value(
            obj.get("receipts").cloned().unwrap_or_else(|| json!([])),
        )
        .map_err(|e| (400, "PATTERN_INVALID_SNAPSHOT", format!("Invalid 'receipts' array: {e}")))?;
        let metrics: Vec<PatternMetric> = serde_json::from_value(
            obj.get("metrics").cloned().unwrap_or_else(|| json!([])),
        )
        .map_err(|e| (400, "PATTERN_INVALID_SNAPSHOT", format!("Invalid 'metrics' array: {e}")))?;

        let mut incoming_ids: HashSet<String> = HashSet::new();
        for p in &patterns {
            if !is_valid_pattern_id(&p.id)
                || !is_valid_domain(&p.domain)
                || !is_valid_status(&p.status)
                || p.title.trim().is_empty()
                || p.intent_signature.trim().is_empty()
                || p.snippet_body.trim().is_empty()
                || p.version < 1
            {
                return Err((
                    400,
                    "PATTERN_INVALID_SNAPSHOT",
                    format!("Snapshot contains invalid pattern entry '{}'.", p.id),
                ));
            }
            incoming_ids.insert(p.id.clone());
        }

        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| (500, "SQLITE_ERROR", format!("Begin sync tx: {e}")))?;

        let mut existing_ids: HashSet<String> = HashSet::new();
        {
            let mut st = tx
                .prepare("SELECT id FROM patterns")
                .map_err(|e| (500, "SQLITE_ERROR", e.to_string()))?;
            let rows = st
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| (500, "SQLITE_ERROR", e.to_string()))?;
            for r in rows.flatten() {
                existing_ids.insert(r);
            }
        }
        let known_pid = |pid: &str| incoming_ids.contains(pid) || existing_ids.contains(pid);

        for p in &patterns {
            if let Some(ref sup) = p.superseded_by {
                if !known_pid(sup) {
                    return Err((
                        400,
                        "PATTERN_INVALID_SNAPSHOT",
                        format!("Pattern '{}' references unknown supersededBy '{}'.", p.id, sup),
                    ));
                }
            }
        }
        for rev in &revisions {
            if rev.revision_id.trim().is_empty() || !known_pid(&rev.pattern_id) {
                return Err((
                    400,
                    "PATTERN_INVALID_SNAPSHOT",
                    format!("Revision '{}' references unknown pattern '{}'.", rev.revision_id, rev.pattern_id),
                ));
            }
        }
        for rec in &receipts {
            if rec.receipt_id.trim().is_empty() || !known_pid(&rec.pattern_id) {
                return Err((
                    400,
                    "PATTERN_INVALID_SNAPSHOT",
                    format!("Receipt '{}' references unknown pattern '{}'.", rec.receipt_id, rec.pattern_id),
                ));
            }
        }
        for met in &metrics {
            if met.metric_id.trim().is_empty() || !known_pid(&met.pattern_id) {
                return Err((
                    400,
                    "PATTERN_INVALID_SNAPSHOT",
                    format!("Metric '{}' references unknown pattern '{}'.", met.metric_id, met.pattern_id),
                ));
            }
        }

        let mut merged_patterns = 0usize;
        let mut skipped_patterns = 0usize;
        let mut won_map: HashMap<String, Option<String>> = HashMap::new();

        for p in &patterns {
            let prov_json = serde_json::to_string(&p.provenance).unwrap_or_else(|_| "{}".into());
            let cur = get_pattern_conn(&tx, &p.id).map_err(|e| (500, "SQLITE_ERROR", e))?;
            let should_write = match cur {
                None => true,
                Some(ref ex) => {
                    p.version > ex.version || (p.version == ex.version && p.updated_at > ex.updated_at)
                }
            };
            if should_write {
                tx.execute(
                    "INSERT INTO patterns
                     (id, domain, title, intent_signature, status, version, superseded_by,
                      snippet_body, anti_pattern_body, rationale, provenance_json, created_by, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?8, ?9, ?10, ?11, ?12)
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
                       updated_at = excluded.updated_at",
                    params![
                        p.id,
                        p.domain,
                        p.title,
                        p.intent_signature,
                        p.status,
                        p.version,
                        p.snippet_body,
                        p.anti_pattern_body,
                        p.rationale,
                        prov_json,
                        p.created_by,
                        p.updated_at,
                    ],
                )
                .map_err(|e| (500, "SQLITE_ERROR", format!("Merge pattern '{}': {e}", p.id)))?;
                won_map.insert(p.id.clone(), p.superseded_by.clone());
                merged_patterns += 1;
            } else {
                skipped_patterns += 1;
            }
        }

        // Pass 2: link superseded_by now that every merged pattern row exists (FK-safe).
        for (pid, sup) in won_map {
            if let Some(ref s) = sup {
                tx.execute(
                    "UPDATE patterns SET superseded_by = ?2 WHERE id = ?1",
                    params![pid, s],
                )
                .map_err(|e| (500, "SQLITE_ERROR", format!("Link superseded_by: {e}")))?;
            }
        }

        let mut inserted_revisions = 0usize;
        for rev in &revisions {
            let n = tx
                .execute(
                    "INSERT OR IGNORE INTO pattern_revisions
                     (revision_id, pattern_id, diff_summary, previous_status, next_status,
                      previous_superseded_by, next_superseded_by, actor, created_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![
                        rev.revision_id,
                        rev.pattern_id,
                        rev.diff_summary,
                        rev.previous_status,
                        rev.next_status,
                        rev.previous_superseded_by,
                        rev.next_superseded_by,
                        rev.actor,
                        rev.created_at,
                    ],
                )
                .map_err(|e| (500, "SQLITE_ERROR", format!("Merge revision: {e}")))?;
            inserted_revisions += n;
        }

        let mut inserted_receipts = 0usize;
        for rec in &receipts {
            let n = tx
                .execute(
                    "INSERT OR IGNORE INTO pattern_receipts
                     (receipt_id, pattern_id, mod_id, source_hash, static_clean, game_session_id,
                      debug_log_clean, portable, verified_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![
                        rec.receipt_id,
                        rec.pattern_id,
                        rec.mod_id,
                        rec.source_hash,
                        if rec.static_clean { 1i64 } else { 0i64 },
                        rec.game_session_id,
                        if rec.debug_log_clean { 1i64 } else { 0i64 },
                        if rec.portable { 1i64 } else { 0i64 },
                        rec.verified_at,
                    ],
                )
                .map_err(|e| (500, "SQLITE_ERROR", format!("Merge receipt: {e}")))?;
            inserted_receipts += n;
        }

        let mut inserted_metrics = 0usize;
        for met in &metrics {
            let n = tx
                .execute(
                    "INSERT OR IGNORE INTO pattern_metrics
                     (metric_id, pattern_id, pitfall_count, polling_timer_count, runtime_cost_ms, measured_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        met.metric_id,
                        met.pattern_id,
                        met.pitfall_count,
                        met.polling_timer_count,
                        met.runtime_cost_ms,
                        met.measured_at,
                    ],
                )
                .map_err(|e| (500, "SQLITE_ERROR", format!("Merge metric: {e}")))?;
            inserted_metrics += n;
        }

        tx.commit()
            .map_err(|e| (500, "SQLITE_ERROR", format!("Commit sync tx: {e}")))?;

        Ok(json!({
            "ok": true,
            "mergedPatterns": merged_patterns,
            "skippedPatterns": skipped_patterns,
            "insertedRevisions": inserted_revisions,
            "insertedReceipts": inserted_receipts,
            "insertedMetrics": inserted_metrics,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn portability_blocks_local_paths_and_mod_globals() {
        let win = check_pattern_portability("<debug_text text=\"C:\\Users\\ken\\mod.xml\"/>", "", &[]);
        assert!(!win.portable);
        let unix = check_pattern_portability("<debug_text text=\"/Users/dev/log\"/>", "", &[]);
        assert!(!unix.portable);
        let leak = check_pattern_portability("<debug_text text=\"$AiLive_temp\"/>", "my_mod", &[]);
        assert!(!leak.portable);
        let mod_leak = check_pattern_portability("<set_value name=\"$customModFlag\"/>", "customMod", &[]);
        assert!(!mod_leak.portable);
        let allowed = check_pattern_portability(
            "<set_value name=\"$customModFlag\"/>",
            "customMod",
            &["customMod".to_string()],
        );
        assert!(allowed.portable);
        let xpath = check_pattern_portability("<add sel=\"/mdscript/cues/cue\"/>", "", &[]);
        assert!(xpath.portable);
    }

    #[test]
    fn pattern_lifecycle_promotion_supersede_revert_and_sync_roundtrip() {
        let tmp = std::env::temp_dir().join(format!("x4serve_pat_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let mut db = ForgeDb::open(&tmp.join("forge.db")).unwrap();

        // Seeded built-in canonical patterns exist
        let seeded = db.search_patterns(Some("md"), None, None, false, None).unwrap();
        assert_eq!(seeded["count"].as_i64(), Some(4));

        // Invalid domain rejected
        let bad_dom = db
            .record_pattern_candidate(
                RecordCandidateInput {
                    id: "bad_1".to_string(),
                    domain: "invalid".to_string(),
                    title: "Bad".to_string(),
                    intent_signature: "x".to_string(),
                    snippet_body: "<cue/>".to_string(),
                    anti_pattern_body: String::new(),
                    rationale: String::new(),
                    provenance: json!({}),
                    created_by: "tester".to_string(),
                    static_clean: false,
                    mod_id: String::new(),
                    allowed_mod_globals: vec![],
                },
                "tester",
            )
            .unwrap_err();
        assert_eq!(bad_dom.0, 400);

        // Candidate 1 becomes canonical on intent
        db.record_pattern_candidate(
            RecordCandidateInput {
                id: "pat_v1".to_string(),
                domain: "md".to_string(),
                title: "Event listener v1".to_string(),
                intent_signature: "md.custom.event_listener".to_string(),
                snippet_body: "<cue name=\"C1\"/>".to_string(),
                anti_pattern_body: "polling_v1".to_string(),
                rationale: "Initial proven listener".to_string(),
                provenance: json!({ "provenMod": "TestMod" }),
                created_by: "claude".to_string(),
                static_clean: true,
                mod_id: "test_mod".to_string(),
                allowed_mod_globals: vec![],
            },
            "claude",
        )
        .unwrap();

        let p1_res = db
            .record_pattern_receipt(
                RecordReceiptInput {
                    pattern_id: "pat_v1".to_string(),
                    mod_id: "test_mod".to_string(),
                    source_hash: "sha_v1".to_string(),
                    static_clean: true,
                    game_session_id: "sess_1".to_string(),
                    debug_log_clean: true,
                    portable: true,
                    allowed_mod_globals: vec![],
                    metrics: Some(MetricInput {
                        pitfall_count: 1,
                        polling_timer_count: 1,
                        runtime_cost_ms: 4.5,
                    }),
                },
                "claude",
            )
            .unwrap();
        assert_eq!(p1_res["promotedTo"].as_str(), Some("canonical"));

        // Leaky candidate blocked from Tier 2
        db.record_pattern_candidate(
            RecordCandidateInput {
                id: "pat_leaky".to_string(),
                domain: "md".to_string(),
                title: "Leaky candidate".to_string(),
                intent_signature: "md.custom.event_listener".to_string(),
                snippet_body: "<debug_text text=\"$AiLive_temp\"/>".to_string(),
                anti_pattern_body: String::new(),
                rationale: String::new(),
                provenance: json!({}),
                created_by: "claude".to_string(),
                static_clean: true,
                mod_id: "test_mod".to_string(),
                allowed_mod_globals: vec![],
            },
            "claude",
        )
        .unwrap();
        let leaky_res = db
            .record_pattern_receipt(
                RecordReceiptInput {
                    pattern_id: "pat_leaky".to_string(),
                    mod_id: "test_mod".to_string(),
                    source_hash: "sha_leak".to_string(),
                    static_clean: true,
                    game_session_id: "sess_2".to_string(),
                    debug_log_clean: true,
                    portable: true,
                    allowed_mod_globals: vec![],
                    metrics: Some(MetricInput {
                        pitfall_count: 0,
                        polling_timer_count: 0,
                        runtime_cost_ms: 0.2,
                    }),
                },
                "claude",
            )
            .unwrap();
        assert_eq!(leaky_res["promotedTo"].as_str(), Some("verified_static"));
        assert_eq!(leaky_res["portability"]["portable"].as_bool(), Some(false));

        // Portable candidate v2 with equal metric stays proven_in_game (no regression, no strict win)
        db.record_pattern_candidate(
            RecordCandidateInput {
                id: "pat_v2".to_string(),
                domain: "md".to_string(),
                title: "Event listener v2".to_string(),
                intent_signature: "md.custom.event_listener".to_string(),
                snippet_body: "<cue name=\"C2\"/>".to_string(),
                anti_pattern_body: String::new(),
                rationale: "Improved listener".to_string(),
                provenance: json!({ "provenMod": "TestMod" }),
                created_by: "claude".to_string(),
                static_clean: false,
                mod_id: "test_mod".to_string(),
                allowed_mod_globals: vec![],
            },
            "claude",
        )
        .unwrap();
        let tie_res = db
            .record_pattern_receipt(
                RecordReceiptInput {
                    pattern_id: "pat_v2".to_string(),
                    mod_id: "test_mod".to_string(),
                    source_hash: "sha_v2_a".to_string(),
                    static_clean: true,
                    game_session_id: "sess_3".to_string(),
                    debug_log_clean: true,
                    portable: true,
                    allowed_mod_globals: vec![],
                    metrics: Some(MetricInput {
                        pitfall_count: 1,
                        polling_timer_count: 1,
                        runtime_cost_ms: 4.5,
                    }),
                },
                "claude",
            )
            .unwrap();
        assert_eq!(tie_res["promotedTo"].as_str(), Some("proven_in_game"));

        // Strictly better metric supersedes pat_v1!
        let win_res = db
            .record_pattern_receipt(
                RecordReceiptInput {
                    pattern_id: "pat_v2".to_string(),
                    mod_id: "test_mod".to_string(),
                    source_hash: "sha_v2_b".to_string(),
                    static_clean: true,
                    game_session_id: "sess_4".to_string(),
                    debug_log_clean: true,
                    portable: true,
                    allowed_mod_globals: vec![],
                    metrics: Some(MetricInput {
                        pitfall_count: 0,
                        polling_timer_count: 0,
                        runtime_cost_ms: 1.2,
                    }),
                },
                "claude",
            )
            .unwrap();
        assert_eq!(win_res["promotedTo"].as_str(), Some("canonical"));
        assert_eq!(win_res["supersededPatternIds"][0].as_str(), Some("pat_v1"));

        // Revert restores pat_v1 to canonical and pat_v2 back to proven_in_game
        let rev_res = db
            .revert_pattern_promotion("pat_v2", "ken", "regression reported in sector test")
            .unwrap();
        assert_eq!(rev_res["pattern"]["status"].as_str(), Some("proven_in_game"));
        assert_eq!(rev_res["restoredIncumbentIds"][0].as_str(), Some("pat_v1"));
        let p1_after = db.search_patterns(None, None, None, true, Some("pat_v1")).unwrap();
        assert_eq!(p1_after["pattern"]["status"].as_str(), Some("canonical"));

        // Export + sync snapshot idempotently into second DB + reject corrupt snapshot
        let snap = db.export_patterns_snapshot().unwrap();
        let mut db2 = ForgeDb::open(&tmp.join("forge2.db")).unwrap();
        let corrupt = db2.import_patterns_snapshot(&json!({ "schemaVersion": "bad" }), "sync").unwrap_err();
        assert_eq!(corrupt.0, 400);
        let merged = db2.import_patterns_snapshot(&snap, "sync").unwrap();
        assert!(merged["mergedPatterns"].as_u64().unwrap() >= 3);
        let merged2 = db2.import_patterns_snapshot(&snap, "sync").unwrap();
        assert_eq!(merged2["mergedPatterns"].as_u64(), Some(0));

        drop(db);
        drop(db2);
        let _ = fs::remove_dir_all(&tmp);
    }
}
