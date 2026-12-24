use crate::config::{expand_tilde, CliTsvSource, PaceConfig};
use crate::model::{CollectionResult, MeterReading, ReadError};
use crate::providers::{parse_iso_utc, run_command_capture, truncate_err};
use anyhow::{bail, Context, Result};
use chrono::{DateTime, Utc};
use serde_json::{Map, Value};
use std::fs;

pub fn collect(
    src: &CliTsvSource,
    config: &PaceConfig,
    now: DateTime<Utc>,
    out: &mut CollectionResult,
) {
    let key = format!("{}:{}", src.pool, src.id);
    let raw = match read_tsv_output(src) {
        Ok(content) => content,
        Err(err) => {
            out.errors.push(ReadError {
                key,
                pool: src.pool.clone(),
                reason: truncate_err(&err.to_string(), 140),
            });
            return;
        }
    };

    let meters = parse_tsv_rows(&raw, src, config, now);
    if meters.is_empty() {
        out.errors.push(ReadError {
            key,
            pool: src.pool.clone(),
            reason: format!(
                "CLI output contained no matching rows (prefix=`{}`, metric=`{}`)",
                src.model_prefix, src.limit_kind
            ),
        });
    } else {
        out.meters.extend(meters);
    }
}

fn read_tsv_output(src: &CliTsvSource) -> Result<String> {
    if let Some(cmd) = &src.command {
        return run_command_capture(cmd, src.timeout_secs);
    }
    if let Some(path) = &src.file_path {
        let expanded = expand_tilde(path);
        return fs::read_to_string(&expanded)
            .with_context(|| format!("failed to read TSV quota file {}", expanded.display()));
    }
    bail!("configure either command or file_path for cli_tsv source")
}

/// Parse tab-separated quota output of the form:
/// `<model_group>\t<limit_kind>\t<percent>%\t<reset_iso8601>`
pub fn parse_tsv_rows(
    raw: &str,
    src: &CliTsvSource,
    config: &PaceConfig,
    now: DateTime<Utc>,
) -> Vec<MeterReading> {
    let mut meters = Vec::new();
    let mut match_idx = 0usize;

    for line in raw.lines() {
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() != 4 {
            continue;
        }
        let group = cols[0].trim();
        let metric = cols[1].trim();
        let pct_str = cols[2].trim().trim_end_matches('%').trim();
        let reset_str = cols[3].trim();

        if !group.starts_with(src.model_prefix.as_str()) || metric != src.limit_kind {
            continue;
        }
        let Ok(raw_pct) = pct_str.parse::<f64>() else {
            continue;
        };
        if !raw_pct.is_finite() {
            continue;
        }
        let Some(reset_at) = parse_iso_utc(reset_str) else {
            continue;
        };

        let used_pct = if src.is_remaining {
            (100.0 - raw_pct).clamp(0.0, 100.0)
        } else {
            raw_pct.clamp(0.0, 100.0)
        };

        let key = if match_idx == 0 {
            format!("{}:{}", src.pool, src.id)
        } else {
            format!("{}:{}:{}", src.pool, src.id, match_idx + 1)
        };
        match_idx += 1;

        let label = match &src.label {
            Some(base) if match_idx == 1 => base.clone(),
            Some(base) => format!("{base} ({group})"),
            None => format!("{} ({group})", src.id),
        };

        let mut meta = Map::new();
        meta.insert("model_group".to_string(), Value::from(group));
        meta.insert("limit_kind".to_string(), Value::from(metric));

        meters.push(MeterReading {
            key,
            pool: src.pool.clone(),
            label,
            used_pct,
            reset_at,
            fetched_at: Some(now),
            window_hours: src.window_hours.unwrap_or(config.default_window_hours),
            stale_after_hours: src.stale_after_hours,
            metadata: meta,
        });
    }

    meters
}
