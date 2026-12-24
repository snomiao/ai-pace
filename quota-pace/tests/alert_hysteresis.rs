use chrono::{Duration, TimeZone, Utc};
use quota_pace::alert::{evaluate_alerts, AlertKind, AlertState};
use quota_pace::config::PaceConfig;
use quota_pace::model::{CollectionResult, MeterReading, ReadError};
use quota_pace::pace::evaluate_report;
use serde_json::Map;
use tempfile::TempDir;

fn t0() -> chrono::DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 12, 24, 12, 0, 0).unwrap()
}

fn single_meter_report(
    used_pct: f64,
    remaining_hours: i64,
    now: chrono::DateTime<Utc>,
    cfg: &PaceConfig,
) -> quota_pace::model::PaceReport {
    let collected = CollectionResult {
        meters: vec![MeterReading {
            key: "codex:primary".into(),
            pool: "codex".into(),
            label: "Codex (primary@example.com)".into(),
            used_pct,
            reset_at: now + Duration::hours(remaining_hours),
            fetched_at: Some(now),
            window_hours: 168.0,
            stale_after_hours: None,
            metadata: Map::new(),
        }],
        errors: vec![],
        skipped: vec![],
    };
    evaluate_report(&collected, cfg, now)
}

#[test]
fn alert_hysteresis_cooldown_and_single_cleared_notice() {
    let cfg = PaceConfig {
        band_pct: 10.0,
        clear_band_pct: 2.0, // triggers at > 10, clears at <= 8
        repeat_interval_secs: 6 * 3600,
        min_consecutive_runs: 1,
        ..Default::default()
    };

    let mut state = AlertState::default();
    let base = t0();

    // T+0h: midpoint (even=50%), used=62% (+12 pts > 10) -> fires fast alert.
    let rep1 = single_meter_report(62.0, 84, base, &cfg);
    let ev1 = evaluate_alerts(&rep1, &cfg, &mut state, base);
    assert_eq!(ev1.notify.len(), 1);
    assert_eq!(ev1.notify[0].key, "codex:primary:fast");
    assert_eq!(ev1.notify[0].kind, AlertKind::Fast);
    assert!(!ev1.notify[0].repeat);
    assert!(ev1.cleared.is_empty());

    // T+1h: used drops to +9 pts (inside hysteresis deadband (8, 10]) -> stays active, suppressed!
    let t1 = base + Duration::hours(1);
    let rep2 = single_meter_report(59.0, 84, t1, &cfg);
    let ev2 = evaluate_alerts(&rep2, &cfg, &mut state, t1);
    assert!(ev2.notify.is_empty());
    assert!(ev2.cleared.is_empty());
    assert_eq!(ev2.suppressed, vec!["codex:primary:fast"]);

    // T+6h: still +9 pts inside hysteresis, repeat cooldown expired -> re-emits with repeat=true.
    let t2 = base + Duration::hours(6);
    let rep3 = single_meter_report(59.0, 84, t2, &cfg);
    let ev3 = evaluate_alerts(&rep3, &cfg, &mut state, t2);
    assert_eq!(ev3.notify.len(), 1);
    assert!(ev3.notify[0].repeat);

    // T+7h: drops to +7 pts (<= 8.0 clear threshold) -> emits cleared ONCE.
    let t3 = base + Duration::hours(7);
    let rep4 = single_meter_report(57.0, 84, t3, &cfg);
    let ev4 = evaluate_alerts(&rep4, &cfg, &mut state, t3);
    assert!(ev4.notify.is_empty());
    assert_eq!(ev4.cleared.len(), 1);
    assert_eq!(ev4.cleared[0].key, "codex:primary:fast");
    assert!(ev4.active_keys.is_empty());

    // T+8h: still +7 pts -> no duplicate cleared notice.
    let t4 = base + Duration::hours(8);
    let rep5 = single_meter_report(57.0, 84, t4, &cfg);
    let ev5 = evaluate_alerts(&rep5, &cfg, &mut state, t4);
    assert!(ev5.notify.is_empty());
    assert!(ev5.cleared.is_empty());
}

#[test]
fn debounce_requires_consecutive_runs_and_handles_nodata() {
    let cfg = PaceConfig {
        min_consecutive_runs: 2,
        ..Default::default()
    };

    let mut state = AlertState::default();
    let base = t0();

    // Run 1: slow (-25 pts) + nodata error -> both pending (1/2).
    let collected = CollectionResult {
        meters: vec![MeterReading {
            key: "gemini:primary".into(),
            pool: "gemini".into(),
            label: "Gemini Primary".into(),
            used_pct: 25.0,
            reset_at: base + Duration::hours(84),
            fetched_at: Some(base),
            window_hours: 168.0,
            stale_after_hours: None,
            metadata: Map::new(),
        }],
        errors: vec![ReadError {
            key: "claude:primary".into(),
            pool: "claude".into(),
            reason: "timeout".into(),
        }],
        skipped: vec![],
    };
    let rep = evaluate_report(&collected, &cfg, base);
    let ev1 = evaluate_alerts(&rep, &cfg, &mut state, base);
    assert!(ev1.notify.is_empty());
    assert_eq!(ev1.pending.len(), 2);

    // Run 2: persists -> both fire!
    let t1 = base + Duration::minutes(15);
    let ev2 = evaluate_alerts(&rep, &cfg, &mut state, t1);
    assert_eq!(ev2.notify.len(), 2);
    assert!(ev2.pending.is_empty());
    assert!(ev2.notify.iter().any(|n| n.kind == AlertKind::Slow));
    assert!(ev2.notify.iter().any(|n| n.kind == AlertKind::NoData));

    // Persist and reload state atomically.
    let dir = TempDir::new().unwrap();
    let state_file = dir.path().join("state.json");
    state.save_atomic(&state_file).unwrap();
    let reloaded = AlertState::load(&state_file).unwrap();
    assert_eq!(reloaded, state);
}
