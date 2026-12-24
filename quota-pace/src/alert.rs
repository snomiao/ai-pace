use crate::config::PaceConfig;
use crate::model::{MeterEvaluation, PaceReport};
use crate::render::format_duration_hours;
use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::Path;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AlertKind {
    Fast,
    Slow,
    NoData,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ActiveAlertRecord {
    pub kind: AlertKind,
    pub first_triggered_at: DateTime<Utc>,
    pub last_notified_at: DateTime<Utc>,
}

/// Persistent alert state supporting repeat cooldowns, hysteresis, debounce,
/// and cleared notifications.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct AlertState {
    #[serde(default)]
    pub active: BTreeMap<String, ActiveAlertRecord>,
    #[serde(default)]
    pub pending: BTreeMap<String, u32>,
}

impl AlertState {
    pub fn load(path: &Path) -> Result<Self> {
        match fs::read_to_string(path) {
            Ok(raw) => serde_json::from_str(&raw)
                .with_context(|| format!("failed to parse alert state {}", path.display())),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(err) => Err(err).with_context(|| format!("failed to read {}", path.display())),
        }
    }

    pub fn save_atomic(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let tmp_path = path.with_extension("json.tmp");
        let payload = serde_json::to_vec_pretty(self)?;
        let mut file = fs::File::create(&tmp_path)
            .with_context(|| format!("failed to create {}", tmp_path.display()))?;
        file.write_all(&payload)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp_path, path)
            .with_context(|| format!("failed to persist state to {}", path.display()))?;
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AlertNotification {
    pub key: String,
    pub kind: AlertKind,
    pub repeat: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ClearedNotification {
    pub key: String,
    pub kind: AlertKind,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PendingAlert {
    pub key: String,
    pub kind: AlertKind,
    pub consecutive_runs: u32,
    pub required_runs: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AlertEvaluation {
    pub evaluated_at: DateTime<Utc>,
    /// Alerts that should be emitted on this run (new or cooldown-expired).
    pub notify: Vec<AlertNotification>,
    /// Alerts that remain active but are currently suppressed by repeat cooldown.
    pub suppressed: Vec<String>,
    /// Alerts currently waiting for `min_consecutive_runs` confirmation.
    pub pending: Vec<PendingAlert>,
    /// Alerts that resolved on this run and should emit a single cleared notice.
    pub cleared: Vec<ClearedNotification>,
    /// All alert keys active after this evaluation.
    pub active_keys: Vec<String>,
}

/// Evaluate alerts against `report` using hysteresis (`clear_band_pct`),
/// debounce (`min_consecutive_runs`), and repeat suppression (`repeat_interval_secs`).
/// Mutates `state` in place (callers decide whether to persist based on `--dry-run`).
pub fn evaluate_alerts(
    report: &PaceReport,
    config: &PaceConfig,
    state: &mut AlertState,
    now: DateTime<Utc>,
) -> AlertEvaluation {
    let clear_threshold = (config.band_pct - config.clear_band_pct).max(0.0);
    let mut candidates: BTreeMap<String, (AlertKind, String)> = BTreeMap::new();

    for pool in &report.pools {
        for meter in &pool.meters {
            if meter.elapsed_hours < config.warmup_hours {
                continue;
            }
            let fast_key = format!("{}:fast", meter.key);
            let slow_key = format!("{}:slow", meter.key);

            let is_fast = meter.delta_pct > config.band_pct
                || (state.active.contains_key(&fast_key) && meter.delta_pct > clear_threshold);
            let is_slow = meter.delta_pct < -config.band_pct
                || (state.active.contains_key(&slow_key) && meter.delta_pct < -clear_threshold);

            if is_fast {
                candidates.insert(
                    fast_key,
                    (AlertKind::Fast, format_fast_alert(meter, config, now)),
                );
            } else if is_slow {
                candidates.insert(
                    slow_key,
                    (AlertKind::Slow, format_slow_alert(meter, config)),
                );
            }
        }
    }

    for err in &report.errors {
        let key = format!("nodata:{}", err.key);
        let msg = format!("pace NO DATA: {} — {}", err.key, err.reason);
        candidates.insert(key, (AlertKind::NoData, msg));
    }

    let candidate_keys: BTreeSet<String> = candidates.keys().cloned().collect();

    // Clear any pending counters whose condition disappeared.
    state.pending.retain(|k, _| candidate_keys.contains(k));

    let mut notify = Vec::new();
    let mut suppressed = Vec::new();
    let mut pending_out = Vec::new();
    let mut cleared = Vec::new();

    // Emit cleared notifications for previously active keys no longer present.
    let stale_active_keys: Vec<String> = state
        .active
        .keys()
        .filter(|k| !candidate_keys.contains(*k))
        .cloned()
        .collect();
    for key in stale_active_keys {
        if let Some(prev) = state.active.remove(&key) {
            cleared.push(ClearedNotification {
                key: key.clone(),
                kind: prev.kind,
                message: format!("pace alert cleared: {key}"),
            });
        }
    }

    let repeat_secs = config.repeat_interval_secs as i64;
    let min_runs = config.min_consecutive_runs.max(1);

    for (key, (kind, message)) in candidates {
        if let Some(rec) = state.active.get_mut(&key) {
            let elapsed_secs = (now - rec.last_notified_at).num_seconds();
            if elapsed_secs >= repeat_secs {
                rec.last_notified_at = now;
                notify.push(AlertNotification {
                    key,
                    kind,
                    repeat: true,
                    message,
                });
            } else {
                suppressed.push(key);
            }
        } else {
            let count = state.pending.entry(key.clone()).or_insert(0);
            *count += 1;
            let cur = *count;
            if cur >= min_runs {
                state.pending.remove(&key);
                state.active.insert(
                    key.clone(),
                    ActiveAlertRecord {
                        kind,
                        first_triggered_at: now,
                        last_notified_at: now,
                    },
                );
                notify.push(AlertNotification {
                    key,
                    kind,
                    repeat: false,
                    message,
                });
            } else {
                pending_out.push(PendingAlert {
                    key,
                    kind,
                    consecutive_runs: cur,
                    required_runs: min_runs,
                });
            }
        }
    }

    let active_keys = state.active.keys().cloned().collect();

    AlertEvaluation {
        evaluated_at: now,
        notify,
        suppressed,
        pending: pending_out,
        cleared,
        active_keys,
    }
}

fn format_fast_alert(meter: &MeterEvaluation, config: &PaceConfig, now: DateTime<Utc>) -> String {
    let mut extra = String::new();
    if let Some(runout) = meter.projected_runout_at {
        let runout_h = ((runout - now).num_seconds() as f64 / 3600.0).max(0.0);
        extra.push_str(&format!(
            " At this rate it runs out in {}.",
            format_duration_hours(runout_h)
        ));
    }
    if let Some(daily) = meter.max_daily_pct_to_last {
        extra.push_str(&format!(
            " To last until reset: at most {daily:.0}% per day."
        ));
    }
    format!(
        "pace too FAST: {} has used {:.0}%, while even pace is {:.0}% ({:+.0} pts, band ±{:.0}). Resets in {}.{}",
        meter.label,
        meter.used_pct,
        meter.even_pct,
        meter.delta_pct,
        config.band_pct,
        format_duration_hours(meter.remaining_hours),
        extra
    )
}

fn format_slow_alert(meter: &MeterEvaluation, config: &PaceConfig) -> String {
    let proj_note = match meter.projected_unused_at_reset_pct {
        Some(proj_unused) if proj_unused > 0.0 => format!(
            " {:.0}% currently unused ({:.0}% projected unused at reset at current rate).",
            meter.remaining_unused_pct, proj_unused
        ),
        _ => format!(
            " {:.0}% would go unused at reset unless usage picks up.",
            meter.remaining_unused_pct
        ),
    };
    format!(
        "pace too SLOW: {} has used {:.0}%, while even pace is {:.0}% ({:+.0} pts, band ±{:.0}). Resets in {}.{}",
        meter.label,
        meter.used_pct,
        meter.even_pct,
        meter.delta_pct,
        config.band_pct,
        format_duration_hours(meter.remaining_hours),
        proj_note
    )
}
