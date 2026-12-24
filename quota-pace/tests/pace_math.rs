use chrono::{Duration, TimeZone, Utc};
use quota_pace::config::PaceConfig;
use quota_pace::model::{CollectionResult, Freshness, MeterReading, PaceStatus, ReadError};
use quota_pace::pace::{evaluate_meter, evaluate_report};
use quota_pace::render::{format_duration_hours, render_summary};
use serde_json::Map;

fn base_time() -> chrono::DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 12, 24, 12, 0, 0).unwrap()
}

fn meter(
    key: &str,
    pool: &str,
    label: &str,
    used_pct: f64,
    remaining_hours: i64,
    window_hours: f64,
    fetched_age_mins: Option<i64>,
) -> MeterReading {
    let now = base_time();
    MeterReading {
        key: key.to_string(),
        pool: pool.to_string(),
        label: label.to_string(),
        used_pct,
        reset_at: now + Duration::hours(remaining_hours),
        fetched_at: fetched_age_mins.map(|m| now - Duration::minutes(m)),
        window_hours,
        stale_after_hours: None,
        metadata: Map::new(),
    }
}

#[test]
fn even_pace_midpoint_on_track_fast_and_slow() {
    let now = base_time();
    let cfg = PaceConfig::default(); // band=10, warmup=6, window=168

    // Exactly halfway through 168h week: elapsed=84h, even=50%.
    let ok = evaluate_meter(
        &meter("codex:a", "codex", "Codex A", 55.0, 84, 168.0, Some(5)),
        &cfg,
        now,
    );
    assert_eq!(ok.even_pct, 50.0);
    assert_eq!(ok.delta_pct, 5.0);
    assert_eq!(ok.status, PaceStatus::OnTrack);
    assert!(matches!(ok.freshness, Freshness::Fresh { .. }));

    // Fast: 75% used at 50% elapsed -> +25 pts, runs out before reset.
    let fast = evaluate_meter(
        &meter("codex:b", "codex", "Codex B", 75.0, 84, 168.0, Some(5)),
        &cfg,
        now,
    );
    assert_eq!(fast.status, PaceStatus::Fast);
    assert_eq!(fast.delta_pct, 25.0);
    assert_eq!(fast.projected_at_reset_pct, Some(150.0));
    assert!(fast.projected_runout_at.is_some());
    let runout = fast.projected_runout_at.unwrap();
    assert!(runout < fast.reset_at);
    // Remaining 25% over 84h (3.5d) => ~7.1% per day max.
    assert_eq!(fast.max_daily_pct_to_last, Some(7.1));

    // Slow: 20% used at 50% elapsed -> -30 pts, 80% remaining unused, 60% projected unused at reset.
    let slow = evaluate_meter(
        &meter("codex:c", "codex", "Codex C", 20.0, 84, 168.0, Some(5)),
        &cfg,
        now,
    );
    assert_eq!(slow.status, PaceStatus::Slow);
    assert_eq!(slow.delta_pct, -30.0);
    assert_eq!(slow.remaining_unused_pct, 80.0);
    assert_eq!(slow.projected_at_reset_pct, Some(40.0));
    assert_eq!(slow.projected_unused_at_reset_pct, Some(60.0));
}

#[test]
fn warmup_period_suppresses_early_window_noise() {
    let now = base_time();
    let cfg = PaceConfig::default(); // warmup=6h

    // 3 hours elapsed (165h remaining), 25% used -> delta > +23 pts, but inside warmup.
    let m = evaluate_meter(
        &meter("claude:a", "claude", "Claude A", 25.0, 165, 168.0, Some(2)),
        &cfg,
        now,
    );
    assert_eq!(m.elapsed_hours, 3.0);
    assert_eq!(m.status, PaceStatus::Warmup);
}

#[test]
fn variable_window_prepaid_credit_tranche_math() {
    let now = base_time();
    let cfg = PaceConfig::default();

    // 30-day (720h) credit grant, 180h remaining -> 540h elapsed (75% even).
    let mut m = meter(
        "claude_api:acct1:0101",
        "claude_api",
        "Claude API acct1",
        30.0,
        180,
        720.0,
        Some(120),
    );
    m.stale_after_hours = Some(13.0);

    let eval = evaluate_meter(&m, &cfg, now);
    assert_eq!(eval.window_hours, 720.0);
    assert_eq!(eval.even_pct, 75.0);
    assert_eq!(eval.delta_pct, -45.0);
    assert_eq!(eval.status, PaceStatus::Slow);
    // 2h old is fresh under 13h stale threshold.
    assert!(matches!(eval.freshness, Freshness::Fresh { .. }));
}

#[test]
fn pool_subtotals_earliest_reset_and_freshness_propagation() {
    let now = base_time();
    let cfg = PaceConfig::default();

    let collected = CollectionResult {
        meters: vec![
            // Claude pool: 2 accounts, one stale (90m old), earlier reset at 48h.
            meter("claude:a", "claude", "Claude A", 60.0, 48, 168.0, Some(10)),
            meter("claude:b", "claude", "Claude B", 40.0, 96, 168.0, Some(90)),
            // Gemini pool: 1 account, earliest fleet-wide reset at 24h, unknown timestamp.
            meter("gemini:a", "gemini", "Gemini A", 10.0, 24, 168.0, None),
        ],
        errors: vec![ReadError {
            key: "codex:primary".to_string(),
            pool: "codex".to_string(),
            reason: "auth.json missing".to_string(),
        }],
        skipped: vec![],
    };

    let report = evaluate_report(&collected, &cfg, now);
    assert_eq!(report.pools.len(), 2);
    assert_eq!(report.pools[0].pool, "claude");
    assert_eq!(report.pools[0].count, 2);
    assert_eq!(report.pools[0].mean_used_pct, 50.0);
    assert_eq!(report.pools[0].earliest_reset_remaining_hours, 48.0);
    assert!(matches!(report.pools[0].freshness, Freshness::Stale { .. }));

    assert_eq!(report.pools[1].pool, "gemini");
    assert_eq!(report.pools[1].freshness, Freshness::Unknown);
    assert_eq!(report.pools[1].status, PaceStatus::Slow);

    let root = report.earliest_reset.as_ref().expect("fleet earliest reset");
    assert_eq!(root.key, "gemini:a");
    assert_eq!(root.remaining_hours, 24.0);

    assert!(report.attention_reasons.contains(&"stale_or_unknown_data".to_string()));
    assert!(report.attention_reasons.contains(&"read_errors".to_string()));
    assert!(report.attention_reasons.contains(&"pace_too_slow".to_string()));

    let rendered = render_summary(&report, 0);
    assert!(rendered.contains("earliest reset in 1.0d (Gemini A)"));
    assert!(rendered.contains("Claude [STALE"));
    assert!(rendered.contains("codex:primary: no data (auth.json missing)"));
}

#[test]
fn duration_formatting_covers_all_units() {
    assert_eq!(format_duration_hours(0.01), "36s");
    assert_eq!(format_duration_hours(0.5), "30.0m");
    assert_eq!(format_duration_hours(5.25), "5.2h");
    assert_eq!(format_duration_hours(72.0), "3.0d");
}
