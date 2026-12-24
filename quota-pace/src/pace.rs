use crate::config::PaceConfig;
use crate::model::{
    CollectionResult, EarliestReset, Freshness, MeterEvaluation, MeterReading, PaceReport,
    PaceStatus, PoolSummary,
};
use chrono::{DateTime, Duration, Utc};
use std::collections::{BTreeMap, BTreeSet};

const PREFERRED_POOL_ORDER: &[&str] = &["claude", "claude_api", "codex", "gemini"];

/// Evaluate even-pace metrics, freshness, projections, per-pool subtotals,
/// and the fleet-wide earliest reset.
pub fn evaluate_report(
    collected: &CollectionResult,
    config: &PaceConfig,
    now: DateTime<Utc>,
) -> PaceReport {
    let mut by_pool: BTreeMap<String, Vec<(MeterEvaluation, f64)>> = BTreeMap::new();

    for meter in &collected.meters {
        let stale_threshold = meter
            .stale_after_hours
            .unwrap_or(config.default_stale_after_hours);
        let eval = evaluate_meter(meter, config, now);
        by_pool
            .entry(meter.pool.clone())
            .or_default()
            .push((eval, stale_threshold));
    }

    let mut ordered_pools = Vec::new();
    let mut seen = BTreeSet::new();
    for &preferred in PREFERRED_POOL_ORDER {
        if by_pool.contains_key(preferred) {
            ordered_pools.push(preferred.to_string());
            seen.insert(preferred.to_string());
        }
    }
    for pool in by_pool.keys() {
        if !seen.contains(pool) {
            ordered_pools.push(pool.clone());
        }
    }

    let mut pools = Vec::new();
    let mut all_meters = Vec::new();

    for pool_id in ordered_pools {
        let Some(entries) = by_pool.remove(&pool_id) else {
            continue;
        };
        if entries.is_empty() {
            continue;
        }
        let count = entries.len();
        let mean_used = entries.iter().map(|(m, _)| m.used_pct).sum::<f64>() / count as f64;
        let mean_even = entries.iter().map(|(m, _)| m.even_pct).sum::<f64>() / count as f64;
        let delta = mean_used - mean_even;

        let all_warmup = entries
            .iter()
            .all(|(m, _)| m.status == PaceStatus::Warmup);
        let status = if all_warmup {
            PaceStatus::Warmup
        } else if delta > config.band_pct {
            PaceStatus::Fast
        } else if delta < -config.band_pct {
            PaceStatus::Slow
        } else {
            PaceStatus::OnTrack
        };

        let earliest_reset_at = entries
            .iter()
            .map(|(m, _)| m.reset_at)
            .min()
            .expect("pool is non-empty");
        let earliest_reset_remaining_hours =
            ((earliest_reset_at - now).num_seconds() as f64 / 3600.0).max(0.0);

        let freshness = compute_pool_freshness(&entries, now);
        let display_name = config
            .pool_names
            .get(&pool_id)
            .cloned()
            .unwrap_or_else(|| default_pool_display_name(&pool_id));

        let meters: Vec<MeterEvaluation> = entries.into_iter().map(|(m, _)| m).collect();
        all_meters.extend(meters.iter().cloned());

        pools.push(PoolSummary {
            pool: pool_id,
            display_name,
            count,
            mean_used_pct: round1(mean_used),
            mean_even_pct: round1(mean_even),
            delta_pct: round1(delta),
            status,
            earliest_reset_at,
            earliest_reset_remaining_hours: round2(earliest_reset_remaining_hours),
            freshness,
            meters,
        });
    }

    let earliest_reset = all_meters
        .iter()
        .min_by_key(|m| m.reset_at)
        .map(|m| EarliestReset {
            key: m.key.clone(),
            pool: m.pool.clone(),
            label: m.label.clone(),
            reset_at: m.reset_at,
            remaining_hours: m.remaining_hours,
        });

    let mut attention_reasons = Vec::new();
    if pools.iter().any(|p| p.freshness.is_problem())
        || all_meters.iter().any(|m| m.freshness.is_problem())
    {
        attention_reasons.push("stale_or_unknown_data".to_string());
    }
    if !collected.errors.is_empty() {
        attention_reasons.push("read_errors".to_string());
    }
    if pools.iter().any(|p| p.status == PaceStatus::Slow)
        || all_meters.iter().any(|m| m.status == PaceStatus::Slow)
    {
        attention_reasons.push("pace_too_slow".to_string());
    }

    PaceReport {
        evaluated_at: now,
        band_pct: config.band_pct,
        warmup_hours: config.warmup_hours,
        earliest_reset,
        pools,
        errors: collected.errors.clone(),
        skipped: collected.skipped.clone(),
        attention_reasons,
    }
}

/// Evaluate a single meter against the linear even-pace diagonal.
pub fn evaluate_meter(
    meter: &MeterReading,
    config: &PaceConfig,
    now: DateTime<Utc>,
) -> MeterEvaluation {
    let window_hours = if meter.window_hours.is_finite() && meter.window_hours > 0.0 {
        meter.window_hours
    } else {
        config.default_window_hours
    };
    let remaining_hours = ((meter.reset_at - now).num_seconds() as f64 / 3600.0).max(0.0);
    let elapsed_hours = (window_hours - remaining_hours).clamp(0.0, window_hours);
    let even_pct = (elapsed_hours / window_hours) * 100.0;
    let delta_pct = meter.used_pct - even_pct;

    let status = if elapsed_hours < config.warmup_hours {
        PaceStatus::Warmup
    } else if delta_pct > config.band_pct {
        PaceStatus::Fast
    } else if delta_pct < -config.band_pct {
        PaceStatus::Slow
    } else {
        PaceStatus::OnTrack
    };

    let stale_after = meter
        .stale_after_hours
        .unwrap_or(config.default_stale_after_hours);
    let freshness = classify_freshness(meter.fetched_at, stale_after, now);

    let remaining_unused_pct = (100.0 - meter.used_pct).max(0.0);

    let (projected_at_reset_pct, projected_unused_at_reset_pct, projected_runout_at) =
        if elapsed_hours > 0.0 {
            let rate_per_hour = meter.used_pct / elapsed_hours;
            let projected_total = meter.used_pct + rate_per_hour * remaining_hours;
            let projected_unused = (100.0 - projected_total).max(0.0);
            let runout = if meter.used_pct < 100.0 && rate_per_hour > 0.0 {
                let hours_left_at_rate = (100.0 - meter.used_pct) / rate_per_hour;
                let runout_secs = (hours_left_at_rate * 3600.0).round();
                if runout_secs.is_finite() && (0.0..1e12).contains(&runout_secs) {
                    let candidate = now + Duration::seconds(runout_secs as i64);
                    if candidate < meter.reset_at {
                        Some(candidate)
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            };
            (Some(round1(projected_total)), Some(round1(projected_unused)), runout)
        } else {
            (None, None, None)
        };

    let max_daily_pct_to_last = if remaining_hours > 0.0 && meter.used_pct < 100.0 {
        Some(round1((100.0 - meter.used_pct) / remaining_hours * 24.0))
    } else {
        None
    };

    MeterEvaluation {
        key: meter.key.clone(),
        pool: meter.pool.clone(),
        label: meter.label.clone(),
        used_pct: round1(meter.used_pct),
        even_pct: round1(even_pct),
        delta_pct: round1(delta_pct),
        window_hours: round2(window_hours),
        elapsed_hours: round2(elapsed_hours),
        remaining_hours: round2(remaining_hours),
        reset_at: meter.reset_at,
        fetched_at: meter.fetched_at,
        freshness,
        status,
        projected_at_reset_pct,
        projected_runout_at,
        max_daily_pct_to_last,
        remaining_unused_pct: round1(remaining_unused_pct),
        projected_unused_at_reset_pct,
        metadata: meter.metadata.clone(),
    }
}

pub fn classify_freshness(
    fetched_at: Option<DateTime<Utc>>,
    stale_after_hours: f64,
    now: DateTime<Utc>,
) -> Freshness {
    let Some(stamp) = fetched_at else {
        return Freshness::Unknown;
    };
    let age_hours = ((now - stamp).num_seconds() as f64 / 3600.0).max(0.0);
    if age_hours > stale_after_hours {
        Freshness::Stale {
            age_hours: round2(age_hours),
        }
    } else {
        Freshness::Fresh {
            age_hours: round2(age_hours),
        }
    }
}

fn compute_pool_freshness(
    entries: &[(MeterEvaluation, f64)],
    now: DateTime<Utc>,
) -> Freshness {
    if entries.iter().any(|(m, _)| m.fetched_at.is_none()) {
        return Freshness::Unknown;
    }
    let mut worst_stale: Option<f64> = None;
    let mut oldest_age: f64 = 0.0;
    for (meter, stale_after) in entries {
        if let Some(stamp) = meter.fetched_at {
            let age_hours = ((now - stamp).num_seconds() as f64 / 3600.0).max(0.0);
            if age_hours > oldest_age {
                oldest_age = age_hours;
            }
            if age_hours > *stale_after {
                worst_stale = Some(worst_stale.map_or(age_hours, |prev| prev.max(age_hours)));
            }
        }
    }
    if let Some(age) = worst_stale {
        Freshness::Stale {
            age_hours: round2(age),
        }
    } else {
        Freshness::Fresh {
            age_hours: round2(oldest_age),
        }
    }
}

fn default_pool_display_name(pool: &str) -> String {
    match pool {
        "claude" => "Claude".to_string(),
        "claude_api" => "Claude API Credits".to_string(),
        "codex" => "Codex".to_string(),
        "gemini" => "Gemini".to_string(),
        other => other.to_string(),
    }
}

fn round1(val: f64) -> f64 {
    (val * 10.0).round() / 10.0
}

fn round2(val: f64) -> f64 {
    (val * 100.0).round() / 100.0
}
