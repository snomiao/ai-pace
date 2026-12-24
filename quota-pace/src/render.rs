use crate::alert::AlertEvaluation;
use crate::model::{Freshness, PaceReport, PaceStatus};
use chrono::{DateTime, FixedOffset, Utc};

/// Format a duration in hours compactly (`45s`, `12.3m`, `4.2h`, `2.5d`).
pub fn format_duration_hours(hours: f64) -> String {
    let secs = (hours * 3600.0).max(0.0);
    if secs >= 86_400.0 {
        format!("{:.1}d", secs / 86_400.0)
    } else if secs >= 3_600.0 {
        format!("{:.1}h", secs / 3_600.0)
    } else if secs >= 60.0 {
        format!("{:.1}m", secs / 60.0)
    } else {
        format!("{secs:.0}s")
    }
}

/// Format a UTC timestamp using the configured offset in minutes.
pub fn format_local_stamp(ts: DateTime<Utc>, tz_offset_minutes: i32) -> String {
    let offset = FixedOffset::east_opt(tz_offset_minutes * 60)
        .unwrap_or_else(|| FixedOffset::east_opt(0).expect("UTC offset"));
    let local = ts.with_timezone(&offset);
    let tz_label = if tz_offset_minutes == 0 {
        "UTC".to_string()
    } else {
        let sign = if tz_offset_minutes >= 0 { '+' } else { '-' };
        let abs_m = tz_offset_minutes.abs();
        let h = abs_m / 60;
        let m = abs_m % 60;
        if m == 0 {
            format!("UTC{sign}{h}")
        } else {
            format!("UTC{sign}{h}:{m:02}")
        }
    };
    format!("{} {tz_label}", local.format("%m/%d %H:%M"))
}

fn freshness_badge(
    freshness: &Freshness,
    fetched_at: Option<DateTime<Utc>>,
    tz_offset_minutes: i32,
) -> String {
    match freshness {
        Freshness::Fresh { .. } => String::new(),
        Freshness::Unknown => " [STALE: unknown update time]".to_string(),
        Freshness::Stale { age_hours } => match fetched_at {
            Some(ts) => format!(
                " [STALE {:.1}h · last updated {}]",
                age_hours,
                format_local_stamp(ts, tz_offset_minutes)
            ),
            None => format!(" [STALE {:.1}h]", age_hours),
        },
    }
}

fn status_marker(status: PaceStatus) -> &'static str {
    match status {
        PaceStatus::Fast => "FAST",
        PaceStatus::Slow => "SLOW",
        PaceStatus::OnTrack => "OK",
        PaceStatus::Warmup => "WARMUP",
    }
}

/// Render a human-readable fleet summary grouped by pool with subtotals and earliest reset.
pub fn render_summary(report: &PaceReport, tz_offset_minutes: i32) -> String {
    let mut lines = Vec::new();
    let root_reset = match &report.earliest_reset {
        Some(er) => format!(
            ", earliest reset in {} ({})",
            format_duration_hours(er.remaining_hours),
            er.label
        ),
        None => String::new(),
    };
    if !report.attention_reasons.is_empty() {
        lines.push(format!(
            "ATTENTION: {}",
            report.attention_reasons.join(", ")
        ));
    }
    lines.push(format!(
        "Quota pace summary ({}{})",
        format_local_stamp(report.evaluated_at, tz_offset_minutes),
        root_reset
    ));

    for pool in &report.pools {
        let oldest = pool.meters.iter().filter_map(|m| m.fetched_at).min();
        let badge = freshness_badge(&pool.freshness, oldest, tz_offset_minutes);
        lines.push(format!(
            "- {}{} ({} account{} subtotal): used {:.0}% vs even {:.0}% ({} {:+.0}), earliest reset in {}",
            pool.display_name,
            badge,
            pool.count,
            if pool.count == 1 { "" } else { "s" },
            pool.mean_used_pct,
            pool.mean_even_pct,
            status_marker(pool.status),
            pool.delta_pct,
            format_duration_hours(pool.earliest_reset_remaining_hours)
        ));
        for meter in &pool.meters {
            let m_badge = freshness_badge(&meter.freshness, meter.fetched_at, tz_offset_minutes);
            lines.push(format!(
                "    - {}{}: used {:.0}% vs even {:.0}% ({} {:+.0}), resets in {}",
                meter.label,
                m_badge,
                meter.used_pct,
                meter.even_pct,
                status_marker(meter.status),
                meter.delta_pct,
                format_duration_hours(meter.remaining_hours)
            ));
        }
    }

    for err in &report.errors {
        lines.push(format!("- {}: no data ({})", err.key, err.reason));
    }

    lines.join("\n")
}

/// Render alerts and cleared events produced by `check`.
pub fn render_alerts(eval: &AlertEvaluation, tz_offset_minutes: i32) -> String {
    let mut lines = Vec::new();
    let stamp = format_local_stamp(eval.evaluated_at, tz_offset_minutes);

    for item in &eval.notify {
        let tag = if item.repeat { "ALERT (repeat)" } else { "ALERT" };
        lines.push(format!("[{tag}] [{}] {}", item.key, item.message));
    }
    for item in &eval.cleared {
        lines.push(format!("[CLEARED] {} ({stamp})", item.message));
    }
    for item in &eval.pending {
        lines.push(format!(
            "[PENDING {}/{}] {}",
            item.consecutive_runs, item.required_runs, item.key
        ));
    }
    if lines.is_empty() {
        if eval.suppressed.is_empty() {
            lines.push(format!("All meters within pace band ({stamp})."));
        } else {
            lines.push(format!(
                "No new alerts ({} active alert(s) in cooldown at {stamp}).",
                eval.suppressed.len()
            ));
        }
    }
    lines.join("\n")
}
