use crate::config::{expand_tilde, CodexApiSource, CodexSessionsSource, PaceConfig};
use crate::http::{HttpClient, HttpRequest};
use crate::model::{CollectionResult, MeterReading, ReadError};
use crate::providers::{parse_iso_utc, truncate_err, AUTH_SCHEME};
use anyhow::{anyhow, bail, Context, Result};
use chrono::{DateTime, Duration, TimeZone, Utc};
use serde_json::{Map, Value};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

pub fn collect_api(
    src: &CodexApiSource,
    config: &PaceConfig,
    http: &dyn HttpClient,
    now: DateTime<Utc>,
    out: &mut CollectionResult,
) {
    let key = format!("{}:{}", src.pool, src.id);
    match fetch_codex_api(src, config, http, now) {
        Ok(meter) => out.meters.push(meter),
        Err(err) => out.errors.push(ReadError {
            key,
            pool: src.pool.clone(),
            reason: truncate_err(&err.to_string(), 140),
        }),
    }
}

pub fn collect_sessions(
    src: &CodexSessionsSource,
    now: DateTime<Utc>,
    out: &mut CollectionResult,
) {
    let key = format!("{}:{}", src.pool, src.id);
    match scan_codex_sessions(src, now) {
        Ok(meter) => out.meters.push(meter),
        Err(err) => out.errors.push(ReadError {
            key,
            pool: src.pool.clone(),
            reason: truncate_err(&err.to_string(), 140),
        }),
    }
}

fn resolve_codex_auth(src: &CodexApiSource) -> Result<(String, String)> {
    if let Some(env_name) = &src.access_token_env {
        if let Ok(token) = std::env::var(env_name) {
            let trimmed = token.trim();
            if !trimmed.is_empty() {
                let account_id = src
                    .account_id_env
                    .as_ref()
                    .and_then(|k| std::env::var(k).ok())
                    .map(|s| s.trim().to_string())
                    .unwrap_or_default();
                return Ok((trimmed.to_string(), account_id));
            }
        }
    }

    let home = src
        .codex_home
        .as_ref()
        .ok_or_else(|| anyhow!("configure codex_home or access_token_env for codex_api source"))?;
    let auth_path = expand_tilde(home).join("auth.json");
    let raw = fs::read_to_string(&auth_path)
        .with_context(|| format!("failed to read {}", auth_path.display()))?;
    let data: Value = serde_json::from_str(&raw).context("invalid auth.json")?;
    let tokens = data
        .get("tokens")
        .and_then(Value::as_object)
        .ok_or_else(|| anyhow!("auth.json missing `tokens` object"))?;
    let access_token = tokens
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("auth.json missing tokens.access_token"))?;
    let account_id = tokens
        .get("account_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    Ok((access_token.to_string(), account_id))
}

fn fetch_codex_api(
    src: &CodexApiSource,
    config: &PaceConfig,
    http: &dyn HttpClient,
    now: DateTime<Utc>,
) -> Result<MeterReading> {
    let (access_token, account_id) = resolve_codex_auth(src)?;
    let req = HttpRequest {
        url: src.endpoint.clone(),
        headers: vec![
            (
                "Authorization".to_string(),
                format!("{AUTH_SCHEME} {access_token}"),
            ),
            ("chatgpt-account-id".to_string(), account_id),
            ("User-Agent".to_string(), "codex-cli".to_string()),
            ("Accept".to_string(), "application/json".to_string()),
        ],
        timeout_secs: config.http_timeout_secs,
    };

    let resp = http.get(&req)?;
    if resp.status == 401 || resp.status == 403 {
        bail!("HTTP {}: codex access token rejected", resp.status);
    }
    if !(200..300).contains(&resp.status) {
        bail!("HTTP {} from codex usage API", resp.status);
    }

    parse_codex_usage_json(&resp.body, src, now)
}

/// Parse the ChatGPT/Codex usage endpoint JSON, selecting the matching weekly window
/// whether it appears as `primary_window` or `secondary_window`.
pub fn parse_codex_usage_json(
    body: &str,
    src: &CodexApiSource,
    now: DateTime<Utc>,
) -> Result<MeterReading> {
    let data: Value = serde_json::from_str(body).context("invalid codex usage JSON")?;
    let rate_limit = data
        .get("rate_limit")
        .and_then(Value::as_object)
        .ok_or_else(|| anyhow!("codex usage response missing `rate_limit`"))?;

    let primary = rate_limit.get("primary_window").and_then(Value::as_object);
    let secondary = rate_limit
        .get("secondary_window")
        .and_then(Value::as_object);

    let chosen = [primary, secondary]
        .into_iter()
        .flatten()
        .find(|w| w.get("limit_window_seconds").and_then(Value::as_u64) == Some(src.window_seconds))
        .or(primary)
        .ok_or_else(|| anyhow!("codex rate_limit contains no windows"))?;

    let actual_secs = chosen
        .get("limit_window_seconds")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if actual_secs != src.window_seconds {
        bail!(
            "codex weekly window not found (got {}s, expected {}s)",
            actual_secs,
            src.window_seconds
        );
    }

    let used_pct = chosen
        .get("used_percent")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0)
        .ok_or_else(|| anyhow!("codex window missing used_percent"))?;

    let reset_epoch = chosen
        .get("reset_at")
        .and_then(Value::as_i64)
        .ok_or_else(|| anyhow!("codex window missing reset_at"))?;
    let reset_at = Utc
        .timestamp_opt(reset_epoch, 0)
        .single()
        .ok_or_else(|| anyhow!("invalid codex reset_at epoch"))?;

    let email_or_id = data
        .get("email")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(&src.id);
    let label = src
        .label
        .clone()
        .unwrap_or_else(|| format!("codex ({email_or_id})"));

    let mut meta = Map::new();
    if let Some(plan) = data.get("plan_type").and_then(Value::as_str) {
        meta.insert("plan_type".to_string(), Value::from(plan));
    }

    Ok(MeterReading {
        key: format!("{}:{}", src.pool, src.id),
        pool: src.pool.clone(),
        label,
        used_pct,
        reset_at,
        fetched_at: Some(now),
        window_hours: actual_secs as f64 / 3600.0,
        stale_after_hours: src.stale_after_hours,
        metadata: meta,
    })
}

/// Offline scanner for `<codex_home>/sessions/**/rollout-*.jsonl` files.
/// Reads the newest `payload.rate_limits` entry matching `src.limit_id`.
pub fn scan_codex_sessions(src: &CodexSessionsSource, now: DateTime<Utc>) -> Result<MeterReading> {
    let sessions_dir = expand_tilde(&src.codex_home).join("sessions");
    if !sessions_dir.is_dir() {
        bail!(
            "codex sessions directory not found at {}",
            sessions_dir.display()
        );
    }

    let mut rollout_files = Vec::new();
    collect_rollout_files(&sessions_dir, &mut rollout_files)?;
    rollout_files.sort_by_key(|a| std::cmp::Reverse(a.0));

    let max_scan_age = Duration::days(src.scan_days as i64);
    let mut best: Option<SessionSnapshot> = None;
    let mut scanned = 0usize;

    for (mtime, path) in rollout_files {
        let mtime_utc = DateTime::<Utc>::from(mtime);
        if now - mtime_utc > max_scan_age {
            break;
        }
        if let Some(cur) = &best {
            if mtime_utc < cur.measured_at {
                break;
            }
        }
        scanned += 1;
        let file = fs::File::open(&path)?;
        let reader = BufReader::new(file);
        for line in reader.lines().map_while(Result::ok) {
            if !line.contains("\"rate_limits\"") {
                continue;
            }
            if let Some(snap) = parse_rollout_line(&line, &src.limit_id) {
                let replace = best
                    .as_ref()
                    .is_none_or(|cur| snap.measured_at > cur.measured_at);
                if replace {
                    best = Some(snap);
                }
            }
        }
    }

    let snap = best.ok_or_else(|| {
        anyhow!(
            "no codex rate_limits snapshot found in {scanned} rollout file(s) of the last {}d",
            src.scan_days
        )
    })?;

    let mut used_pct = snap.used_pct;
    let mut reset_at = snap.reset_at;
    let mut meta = Map::new();
    meta.insert("source".to_string(), Value::from("rollout_sessions"));
    if let Some(plan) = snap.plan_type {
        meta.insert("plan_type".to_string(), Value::from(plan));
    }

    // If the recorded window reset has already passed with no newer session, usage is 0%
    // for a fresh full window.
    if reset_at <= now {
        meta.insert("window_reset_elapsed".to_string(), Value::from(true));
        used_pct = 0.0;
        reset_at = now + Duration::seconds((snap.window_hours * 3600.0) as i64);
    }

    let label = src
        .label
        .clone()
        .unwrap_or_else(|| format!("codex ({})", src.id));

    Ok(MeterReading {
        key: format!("{}:{}", src.pool, src.id),
        pool: src.pool.clone(),
        label,
        used_pct,
        reset_at,
        fetched_at: Some(snap.measured_at),
        window_hours: snap.window_hours,
        stale_after_hours: Some(src.stale_after_hours),
        metadata: meta,
    })
}

struct SessionSnapshot {
    measured_at: DateTime<Utc>,
    used_pct: f64,
    reset_at: DateTime<Utc>,
    window_hours: f64,
    plan_type: Option<String>,
}

fn parse_rollout_line(line: &str, expected_limit_id: &str) -> Option<SessionSnapshot> {
    let val: Value = serde_json::from_str(line).ok()?;
    let measured_at = val
        .get("timestamp")
        .and_then(Value::as_str)
        .and_then(parse_iso_utc)?;
    let rl = val
        .get("payload")?
        .get("rate_limits")
        .and_then(Value::as_object)?;
    if rl.get("limit_id").and_then(Value::as_str) != Some(expected_limit_id) {
        return None;
    }

    // Prefer a 7-day window (10080 minutes) if secondary exists, otherwise primary.
    let primary = rl.get("primary").and_then(Value::as_object);
    let secondary = rl.get("secondary").and_then(Value::as_object);
    let window = [primary, secondary]
        .into_iter()
        .flatten()
        .find(|w| w.get("window_minutes").and_then(Value::as_u64) == Some(10_080))
        .or(primary)?;

    let used_pct = window.get("used_percent").and_then(Value::as_f64)?;
    let resets_at_epoch = window.get("resets_at").and_then(Value::as_i64)?;
    let reset_at = Utc.timestamp_opt(resets_at_epoch, 0).single()?;
    let window_minutes = window
        .get("window_minutes")
        .and_then(Value::as_f64)
        .unwrap_or(10_080.0);

    Some(SessionSnapshot {
        measured_at,
        used_pct,
        reset_at,
        window_hours: window_minutes / 60.0,
        plan_type: rl
            .get("plan_type")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
    })
}

fn collect_rollout_files(dir: &Path, out: &mut Vec<(SystemTime, PathBuf)>) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if path.is_dir() {
            collect_rollout_files(&path, out)?;
        } else if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            if name.starts_with("rollout-") && name.ends_with(".jsonl") {
                let mtime = entry.metadata()?.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                out.push((mtime, path));
            }
        }
    }
    Ok(())
}
