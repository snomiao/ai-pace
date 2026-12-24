use crate::config::{expand_tilde, ClaudeApiCreditsSource, ClaudeCreditsFileSource, PaceConfig};
use crate::http::{HttpClient, HttpRequest};
use crate::model::{CollectionResult, MeterReading, ReadError};
use crate::providers::{atomic_write_secret, parse_iso_utc, truncate_err};
use anyhow::{anyhow, bail, Context, Result};
use chrono::{DateTime, Utc};
use serde_json::{Map, Value};
use std::fs;
use std::path::PathBuf;

const DEFAULT_UA: &str = "Mozilla/5.0 (compatible; quota-pace/0.1)";

pub fn collect_live(
    src: &ClaudeApiCreditsSource,
    config: &PaceConfig,
    http: &dyn HttpClient,
    now: DateTime<Utc>,
    out: &mut CollectionResult,
) {
    let key = format!("{}:{}", src.pool, src.id);
    match fetch_live_credits(src, config, http, now) {
        Ok(meters) => {
            if meters.is_empty() {
                out.errors.push(ReadError {
                    key,
                    pool: src.pool.clone(),
                    reason: "no active unexpired credit tranches in response".to_string(),
                });
            } else {
                out.meters.extend(meters);
            }
        }
        Err(err) => out.errors.push(ReadError {
            key,
            pool: src.pool.clone(),
            reason: truncate_err(&err.to_string(), 140),
        }),
    }
}

pub fn collect_file(src: &ClaudeCreditsFileSource, now: DateTime<Utc>, out: &mut CollectionResult) {
    let expanded = expand_tilde(&src.path);
    let raw = match fs::read_to_string(&expanded) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            out.errors.push(ReadError {
                key: format!("{}:{}", src.pool, src.id),
                pool: src.pool.clone(),
                reason: format!("credits snapshot file missing ({})", expanded.display()),
            });
            return;
        }
        Err(err) => {
            out.errors.push(ReadError {
                key: format!("{}:{}", src.pool, src.id),
                pool: src.pool.clone(),
                reason: truncate_err(&format!("credits file unreadable: {err}"), 140),
            });
            return;
        }
    };

    if let Err(err) = parse_credits_snapshot(&raw, src, now, out) {
        out.errors.push(ReadError {
            key: format!("{}:{}", src.pool, src.id),
            pool: src.pool.clone(),
            reason: truncate_err(&err.to_string(), 140),
        });
    }
}

fn resolve_value(
    inline: Option<&String>,
    env_name: Option<&String>,
    file_path: Option<&PathBuf>,
    kind: &str,
) -> Result<(String, Option<PathBuf>)> {
    if let Some(val) = inline.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        return Ok((val.to_string(), None));
    }
    if let Some(env_key) = env_name {
        if let Ok(val) = std::env::var(env_key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Ok((trimmed.to_string(), None));
            }
        }
    }
    if let Some(path) = file_path {
        let expanded = expand_tilde(path);
        let raw = fs::read_to_string(&expanded)
            .with_context(|| format!("missing {kind} file at {}", expanded.display()))?;
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            bail!("{kind} file {} is empty", expanded.display());
        }
        return Ok((trimmed.to_string(), Some(expanded)));
    }
    bail!("no {kind} configured")
}

fn fetch_live_credits(
    src: &ClaudeApiCreditsSource,
    config: &PaceConfig,
    http: &dyn HttpClient,
    now: DateTime<Utc>,
) -> Result<Vec<MeterReading>> {
    let (org_id, _) = resolve_value(
        src.org_id.as_ref(),
        src.org_id_env.as_ref(),
        src.org_id_file.as_ref(),
        "organization id",
    )?;
    let (session_key, key_file_path) = resolve_value(
        None,
        src.session_key_env.as_ref(),
        src.session_key_file.as_ref(),
        "session key",
    )?;

    let url = format!(
        "{}/api/organizations/{org_id}/prepaid/credits",
        src.base_url.trim_end_matches('/')
    );
    let req = HttpRequest {
        url,
        headers: vec![
            ("Cookie".to_string(), format!("sessionKey={session_key}")),
            ("User-Agent".to_string(), DEFAULT_UA.to_string()),
            ("Accept".to_string(), "application/json".to_string()),
        ],
        timeout_secs: config.http_timeout_secs,
    };

    let resp = http.get(&req)?;
    if resp.status == 401 || resp.status == 403 {
        bail!(
            "HTTP {}: Console session cookie rejected; re-login needed",
            resp.status
        );
    }
    if !(200..300).contains(&resp.status) {
        bail!("HTTP {} from prepaid credits endpoint", resp.status);
    }

    // Persist rotated sessionKey cookie safely with 0600 permissions if sourced from a file.
    if src.persist_rotated_cookie {
        if let Some(path) = key_file_path {
            if let Some(rotated) = extract_rotated_session_key(&resp.headers_all("set-cookie")) {
                if rotated != session_key {
                    atomic_write_secret(&path, &rotated)?;
                }
            }
        }
    }

    let data: Value =
        serde_json::from_str(&resp.body).context("invalid prepaid credits JSON response")?;
    let tranches = data
        .get("promo_tranches")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("no promo_tranches array in response"))?;

    let prefix = src
        .label
        .clone()
        .unwrap_or_else(|| format!("Claude API {}", src.id));
    let mut meters = Vec::new();
    for tranche in tranches {
        let Some(obj) = tranche.as_object() else {
            continue;
        };
        let total_minor = obj
            .get("granted_amount_minor_units")
            .and_then(Value::as_f64)
            .ok_or_else(|| anyhow!("tranche missing granted_amount_minor_units"))?;
        let left_minor = obj
            .get("remaining_amount_minor_units")
            .and_then(Value::as_f64)
            .ok_or_else(|| anyhow!("tranche missing remaining_amount_minor_units"))?;
        let granted_raw = obj
            .get("granted_at")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("tranche missing granted_at"))?;
        let expires_raw = obj
            .get("shown_expires_at")
            .or_else(|| obj.get("expires_at"))
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("tranche missing expires_at"))?;

        let granted_at =
            parse_iso_utc(granted_raw).ok_or_else(|| anyhow!("invalid tranche granted_at"))?;
        let expires_at =
            parse_iso_utc(expires_raw).ok_or_else(|| anyhow!("invalid tranche expires_at"))?;
        if expires_at <= now || total_minor <= 0.0 {
            continue;
        }

        let total = total_minor / 100.0;
        let left = left_minor / 100.0;
        let used_pct = ((total - left) / total * 100.0).clamp(0.0, 100.0);
        let window_hours = ((expires_at - granted_at).num_seconds() as f64 / 3600.0).max(1.0);

        let mut meta = Map::new();
        meta.insert("left_usd".to_string(), Value::from(left));
        meta.insert("total_usd".to_string(), Value::from(total));
        if let Some(name) = obj
            .get("name")
            .or_else(|| obj.get("program_id"))
            .and_then(Value::as_str)
        {
            meta.insert("tranche_name".to_string(), Value::from(name));
        }

        let expiry_tag = expires_at.format("%m%d");
        meters.push(MeterReading {
            key: format!("{}:{}:{expiry_tag}", src.pool, src.id),
            pool: src.pool.clone(),
            label: format!(
                "{prefix} ${left:.2} left of ${total:.0}, expires {} UTC",
                expires_at.format("%m-%d %H:%M")
            ),
            used_pct,
            reset_at: expires_at,
            fetched_at: Some(now),
            window_hours,
            stale_after_hours: src.stale_after_hours,
            metadata: meta,
        });
    }

    Ok(meters)
}

/// Extract a rotated `sessionKey` value from `Set-Cookie` response headers.
pub fn extract_rotated_session_key(set_cookies: &[&str]) -> Option<String> {
    for header in set_cookies {
        let first_pair = header.split(';').next()?.trim();
        if let Some(val) = first_pair.strip_prefix("sessionKey=") {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Parse a cached `credits.json` snapshot file produced by a scheduled fetcher.
pub fn parse_credits_snapshot(
    raw: &str,
    src: &ClaudeCreditsFileSource,
    now: DateTime<Utc>,
    out: &mut CollectionResult,
) -> Result<()> {
    let data: Value = serde_json::from_str(raw).context("invalid credits snapshot JSON")?;
    let checked_raw = data
        .get("checked")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("credits snapshot missing `checked` timestamp"))?;
    let checked_at =
        parse_iso_utc(checked_raw).ok_or_else(|| anyhow!("invalid `checked` timestamp"))?;

    let age_hours = (now - checked_at).num_seconds() as f64 / 3600.0;
    let paused = src
        .pause_file
        .as_ref()
        .is_some_and(|p| expand_tilde(p).exists());
    if age_hours > src.max_age_hours && !paused {
        out.errors.push(ReadError {
            key: format!("{}:{}", src.pool, src.id),
            pool: src.pool.clone(),
            reason: format!("credits snapshot is {age_hours:.0}h old"),
        });
    }

    let accounts = data
        .get("accounts")
        .and_then(Value::as_object)
        .ok_or_else(|| anyhow!("credits snapshot missing `accounts` map"))?;

    for (acct_name, acct_val) in accounts {
        let Some(acct_obj) = acct_val.as_object() else {
            continue;
        };
        if let Some(err_msg) = acct_obj.get("error").and_then(Value::as_str) {
            out.errors.push(ReadError {
                key: format!("{}:{acct_name}", src.pool),
                pool: src.pool.clone(),
                reason: err_msg.to_string(),
            });
            continue;
        }
        let Some(grants) = acct_obj.get("grants").and_then(Value::as_array) else {
            continue;
        };
        for grant in grants {
            let Some(g) = grant.as_object() else {
                continue;
            };
            let Some(exp) = g
                .get("expires")
                .and_then(Value::as_str)
                .and_then(parse_iso_utc)
            else {
                continue;
            };
            let Some(granted) = g
                .get("granted")
                .and_then(Value::as_str)
                .and_then(parse_iso_utc)
            else {
                continue;
            };
            if exp <= now {
                continue;
            }
            let Some(total) = g.get("total").and_then(Value::as_f64) else {
                continue;
            };
            let Some(left) = g.get("left").and_then(Value::as_f64) else {
                continue;
            };
            if total <= 0.0 {
                continue;
            }
            let used_pct = ((total - left) / total * 100.0).clamp(0.0, 100.0);
            let window_hours = ((exp - granted).num_seconds() as f64 / 3600.0).max(1.0);
            let mut meta = Map::new();
            meta.insert("left_usd".to_string(), Value::from(left));
            meta.insert("total_usd".to_string(), Value::from(total));
            if let Some(name) = g.get("name").and_then(Value::as_str) {
                meta.insert("tranche_name".to_string(), Value::from(name));
            }
            out.meters.push(MeterReading {
                key: format!("{}:{acct_name}:{}", src.pool, exp.format("%m%d")),
                pool: src.pool.clone(),
                label: format!(
                    "Claude API {acct_name} ${left:.2} left of ${total:.0}, expires {} UTC",
                    exp.format("%m-%d %H:%M")
                ),
                used_pct,
                reset_at: exp,
                fetched_at: Some(checked_at),
                window_hours,
                stale_after_hours: Some(src.max_age_hours),
                metadata: meta,
            });
        }
    }

    Ok(())
}
