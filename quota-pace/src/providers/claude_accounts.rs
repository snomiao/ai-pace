use crate::config::{expand_tilde, ClaudeAccountsJsonSource, PaceConfig};
use crate::model::{CollectionResult, MeterReading, ReadError, SkippedEntry};
use crate::providers::{parse_countdown, parse_iso_utc, run_command_capture, truncate_err};
use anyhow::{bail, Context, Result};
use chrono::{DateTime, Utc};
use serde_json::{Map, Value};
use std::fs;

pub fn collect(
    src: &ClaudeAccountsJsonSource,
    config: &PaceConfig,
    now: DateTime<Utc>,
    out: &mut CollectionResult,
) {
    let raw = match read_payload(src) {
        Ok(payload) => payload,
        Err(err) => {
            out.errors.push(ReadError {
                key: format!("{}:{}", src.pool, src.id),
                pool: src.pool.clone(),
                reason: truncate_err(&err.to_string(), 140),
            });
            return;
        }
    };

    if let Err(err) = parse_accounts_json(&raw, src, config, now, out) {
        out.errors.push(ReadError {
            key: format!("{}:{}", src.pool, src.id),
            pool: src.pool.clone(),
            reason: truncate_err(&err.to_string(), 140),
        });
    }
}

fn read_payload(src: &ClaudeAccountsJsonSource) -> Result<String> {
    if let Some(cmd) = &src.command {
        return run_command_capture(cmd, src.timeout_secs);
    }
    if let Some(path) = &src.file_path {
        let expanded = expand_tilde(path);
        return fs::read_to_string(&expanded).with_context(|| {
            format!(
                "unable to read accounts JSON file at {}",
                expanded.display()
            )
        });
    }
    bail!("configure either command or file_path for claude_accounts_json source")
}

/// Parse `{ "accounts": [ ... ] }` JSON snapshots with `lastGoodUsage` fallback
/// and countdown-based reset recovery when `resetsAt` is absent.
pub fn parse_accounts_json(
    raw: &str,
    src: &ClaudeAccountsJsonSource,
    config: &PaceConfig,
    _now: DateTime<Utc>,
    out: &mut CollectionResult,
) -> Result<()> {
    let root: Value = serde_json::from_str(raw).context("invalid accounts JSON payload")?;
    let accounts = root
        .get("accounts")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow::anyhow!("accounts JSON missing `accounts` array"))?;

    let mut readable_count = 0usize;
    let mut skipped_api_key_count = 0usize;

    for account in accounts {
        let Some(obj) = account.as_object() else {
            continue;
        };
        let email = obj
            .get("email")
            .and_then(Value::as_str)
            .unwrap_or("unknown");

        if src
            .exclude_patterns
            .iter()
            .any(|pat| !pat.is_empty() && email.contains(pat.as_str()))
        {
            continue;
        }

        let is_org = obj
            .get("organizationName")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        let account_tag = format!("{email} {}", if is_org { "org" } else { "personal" });
        let status = obj.get("usageStatus").and_then(Value::as_str).unwrap_or("");

        if status == "api_key" {
            skipped_api_key_count += 1;
            out.skipped.push(SkippedEntry {
                key: format!("{}:{}", src.pool, account_tag),
                pool: src.pool.clone(),
                reason: "api_key account (no subscription weekly quota)".to_string(),
            });
            continue;
        }

        let mut usage = obj.get("usage").and_then(Value::as_object);
        let mut fetched_at = obj
            .get("usageFetchedAt")
            .and_then(Value::as_str)
            .and_then(parse_iso_utc);

        // Preserve display continuity when a live poll fails temporarily by falling back
        // to the last known good snapshot and its original measurement timestamp.
        if usage.is_none() && status == "unavailable" {
            usage = obj.get("lastGoodUsage").and_then(Value::as_object);
            fetched_at = obj
                .get("lastGoodFetchedAt")
                .and_then(Value::as_str)
                .and_then(parse_iso_utc);
        }

        let seven_day = usage
            .and_then(|u| u.get("sevenDay"))
            .and_then(Value::as_object);

        let pct = seven_day
            .and_then(|w| w.get("pct"))
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v >= 0.0);

        let reset_at = seven_day.and_then(|w| resolve_weekly_reset(w, fetched_at));

        match (pct, reset_at) {
            (Some(used_pct), Some(reset_at)) => {
                let mut meta = Map::new();
                if let Some(org_name) = obj
                    .get("organizationName")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    meta.insert("organization".to_string(), Value::from(org_name));
                }
                if !status.is_empty() {
                    meta.insert("usage_status".to_string(), Value::from(status));
                }
                out.meters.push(MeterReading {
                    key: format!("{}:{}", src.pool, account_tag),
                    pool: src.pool.clone(),
                    label: format!("Claude ({account_tag})"),
                    used_pct,
                    reset_at,
                    fetched_at,
                    window_hours: src.window_hours.unwrap_or(config.default_window_hours),
                    stale_after_hours: src.stale_after_hours,
                    metadata: meta,
                });
                readable_count += 1;
            }
            _ => {
                if src.report_unreadable_accounts {
                    let detail = obj
                        .get("usageError")
                        .and_then(Value::as_str)
                        .map(|e| format!("no readable weekly measurement ({e})"))
                        .unwrap_or_else(|| "no readable weekly measurement".to_string());
                    out.errors.push(ReadError {
                        key: format!("{}:{}", src.pool, account_tag),
                        pool: src.pool.clone(),
                        reason: detail,
                    });
                }
            }
        }
    }

    if readable_count == 0 && skipped_api_key_count == 0 {
        out.errors.push(ReadError {
            key: format!("{}:{}", src.pool, src.id),
            pool: src.pool.clone(),
            reason: "accounts JSON returned no readable 7d meters".to_string(),
        });
    }

    Ok(())
}

/// Resolve reset timestamp from `resetsAt` ISO-8601 string, or fall back to
/// `fetched_at + parse_countdown(countdown)` for legacy snapshots.
pub fn resolve_weekly_reset(
    window: &Map<String, Value>,
    fetched_at: Option<DateTime<Utc>>,
) -> Option<DateTime<Utc>> {
    if let Some(reset) = window
        .get("resetsAt")
        .and_then(Value::as_str)
        .and_then(parse_iso_utc)
    {
        return Some(reset);
    }
    let countdown = window.get("countdown").and_then(Value::as_str)?;
    let duration = parse_countdown(countdown)?;
    fetched_at.map(|ts| ts + duration)
}
