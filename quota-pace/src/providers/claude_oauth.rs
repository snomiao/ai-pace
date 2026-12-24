use crate::config::{expand_tilde, ClaudeOauthSource, PaceConfig};
use crate::http::{HttpClient, HttpRequest, HttpResponse};
use crate::model::{CollectionResult, MeterReading, ReadError};
use crate::providers::{parse_iso_utc, truncate_err, AUTH_SCHEME};
use anyhow::{anyhow, bail, Context, Result};
use chrono::{DateTime, TimeZone, Utc};
use serde_json::{Map, Value};
use std::fs;

const OAUTH_BETA_HEADER: &str = "oauth-2025-04-20";

pub fn collect(
    src: &ClaudeOauthSource,
    config: &PaceConfig,
    http: &dyn HttpClient,
    now: DateTime<Utc>,
    out: &mut CollectionResult,
) {
    let key = format!("{}:{}", src.pool, src.id);
    match fetch_one(src, config, http, now) {
        Ok(meter) => out.meters.push(meter),
        Err(err) => out.errors.push(ReadError {
            key,
            pool: src.pool.clone(),
            reason: truncate_err(&err.to_string(), 140),
        }),
    }
}

fn resolve_access_token(src: &ClaudeOauthSource) -> Result<String> {
    if let Some(env_name) = &src.access_token_env {
        if let Ok(token) = std::env::var(env_name) {
            let trimmed = token.trim();
            if !trimmed.is_empty() {
                return Ok(trimmed.to_string());
            }
        }
    }
    if let Some(path) = &src.credentials_path {
        let expanded = expand_tilde(path);
        let raw = fs::read_to_string(&expanded).with_context(|| {
            format!("unable to read OAuth credentials at {}", expanded.display())
        })?;
        let data: Value = serde_json::from_str(&raw).context("invalid credentials JSON")?;
        let token = data
            .get("claudeAiOauth")
            .and_then(|o| o.get("accessToken"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow!("credentials JSON missing claudeAiOauth.accessToken"))?;
        return Ok(token.to_string());
    }
    bail!("configure credentials_path or access_token_env for claude_oauth source")
}

fn fetch_one(
    src: &ClaudeOauthSource,
    config: &PaceConfig,
    http: &dyn HttpClient,
    now: DateTime<Utc>,
) -> Result<MeterReading> {
    let token = resolve_access_token(src)?;
    let req = HttpRequest {
        url: src.endpoint.clone(),
        headers: vec![
            ("Authorization".to_string(), format!("{AUTH_SCHEME} {token}")),
            ("anthropic-beta".to_string(), OAUTH_BETA_HEADER.to_string()),
            ("User-Agent".to_string(), "quota-pace/0.1".to_string()),
            ("Accept".to_string(), "application/json".to_string()),
        ],
        timeout_secs: config.http_timeout_secs,
    };
    let resp = http.get(&req)?;
    if resp.status == 401 || resp.status == 403 {
        bail!("HTTP {}: OAuth token rejected or expired", resp.status);
    }
    if !(200..300).contains(&resp.status) {
        bail!("HTTP {} from OAuth usage endpoint", resp.status);
    }

    let (used_pct, reset_at, metadata) = parse_oauth_usage_response(&resp)?;
    let label = src
        .label
        .clone()
        .unwrap_or_else(|| format!("Claude ({})", src.id));

    Ok(MeterReading {
        key: format!("{}:{}", src.pool, src.id),
        pool: src.pool.clone(),
        label,
        used_pct,
        reset_at,
        fetched_at: Some(now),
        window_hours: src.window_hours.unwrap_or(config.default_window_hours),
        stale_after_hours: src.stale_after_hours,
        metadata,
    })
}

/// Parse weekly utilization and reset time from either the JSON body (`seven_day`)
/// or Anthropic's unified rate-limit headers (`anthropic-ratelimit-unified-7d-*`).
pub fn parse_oauth_usage_response(
    resp: &HttpResponse,
) -> Result<(f64, DateTime<Utc>, Map<String, Value>)> {
    if let Ok(data) = serde_json::from_str::<Value>(&resp.body) {
        if let Some(seven_day) = data.get("seven_day").and_then(Value::as_object) {
            let used = seven_day
                .get("utilization")
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite() && *v >= 0.0)
                .ok_or_else(|| anyhow!("seven_day.utilization missing or invalid"))?;
            let reset_raw = seven_day
                .get("resets_at")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow!("seven_day.resets_at missing"))?;
            let reset_at = parse_iso_utc(reset_raw)
                .ok_or_else(|| anyhow!("seven_day.resets_at unparseable"))?;

            let mut meta = Map::new();
            if let Some(five_h) = data.get("five_hour").and_then(Value::as_object) {
                if let Some(u5) = five_h.get("utilization").and_then(Value::as_f64) {
                    meta.insert("five_hour_pct".to_string(), Value::from(u5));
                }
            }
            return Ok((used, reset_at, meta));
        }
    }

    // Fallback: parse unified rate-limit headers if present.
    if let Some((used, reset_at)) = parse_unified_headers(resp) {
        let mut meta = Map::new();
        meta.insert("source".to_string(), Value::from("headers"));
        return Ok((used, reset_at, meta));
    }

    bail!("response contained neither seven_day JSON window nor unified 7d headers")
}

/// Parse `anthropic-ratelimit-unified-7d-utilization` (0..1 fraction) and
/// `anthropic-ratelimit-unified-7d-reset` (Unix epoch seconds).
pub fn parse_unified_headers(resp: &HttpResponse) -> Option<(f64, DateTime<Utc>)> {
    let frac: f64 = resp
        .header("anthropic-ratelimit-unified-7d-utilization")?
        .trim()
        .parse()
        .ok()?;
    if !frac.is_finite() || frac < 0.0 {
        return None;
    }
    let reset_epoch: f64 = resp
        .header("anthropic-ratelimit-unified-7d-reset")?
        .trim()
        .parse()
        .ok()?;
    if !reset_epoch.is_finite() || reset_epoch <= 0.0 {
        return None;
    }
    let reset_at = Utc.timestamp_opt(reset_epoch as i64, 0).single()?;
    Some(((frac * 10000.0).round() / 100.0, reset_at))
}
