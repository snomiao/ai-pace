use chrono::{Duration, Utc};
use quota_pace::config::PaceConfig;
use serde_json::Value;
use std::fs;
use std::path::Path;
use std::process::Command;
use tempfile::TempDir;

fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_quota-pace")
}

#[test]
fn example_configs_parse_and_validate() {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let json_cfg = PaceConfig::from_path(&manifest_dir.join("examples/config.example.json")).unwrap();
    let toml_cfg = PaceConfig::from_path(&manifest_dir.join("examples/config.example.toml")).unwrap();
    assert!(!json_cfg.sources.is_empty());
    assert!(!toml_cfg.sources.is_empty());
}

#[test]
fn cli_init_emits_valid_json_and_toml() {
    let out_json = Command::new(bin())
        .args(["init", "--format", "json"])
        .output()
        .unwrap();
    assert!(out_json.status.success());
    let parsed: Value = serde_json::from_slice(&out_json.stdout).unwrap();
    assert!(parsed.get("sources").unwrap().is_array());

    let out_toml = Command::new(bin())
        .args(["init", "--format", "toml"])
        .output()
        .unwrap();
    assert!(out_toml.status.success());
    let raw_toml = String::from_utf8(out_toml.stdout).unwrap();
    assert!(raw_toml.contains("band_pct"));
}

#[test]
fn cli_summary_and_check_end_to_end_offline() {
    let dir = TempDir::new().unwrap();
    let now = Utc::now();
    let reset_iso = (now + Duration::hours(84)).to_rfc3339();
    let fetched_iso = (now - Duration::minutes(5)).to_rfc3339();

    let cfg_path = dir.path().join("pace.toml");
    let state_path = dir.path().join("state.json");
    fs::write(
        &cfg_path,
        format!(
            r#"
band_pct = 10.0
clear_band_pct = 2.0
warmup_hours = 6.0
repeat_interval_secs = 21600
state_path = "{}"

[[sources]]
type = "static_meter"
key = "codex:primary"
pool = "codex"
label = "Codex (primary@example.com)"
used_pct = 20.0
reset_at = "{reset_iso}"
fetched_at = "{fetched_iso}"
window_hours = 168.0
"#,
            state_path.display()
        ),
    )
    .unwrap();

    // Summary JSON
    let sum = Command::new(bin())
        .args(["summary", "--config"])
        .arg(&cfg_path)
        .arg("--json")
        .output()
        .unwrap();
    assert!(sum.status.success());
    let sum_json: Value = serde_json::from_slice(&sum.stdout).unwrap();
    assert_eq!(sum_json["pools"][0]["pool"], "codex");
    assert_eq!(sum_json["pools"][0]["status"], "slow");

    // Check --dry-run does not create state file
    let dry = Command::new(bin())
        .args(["check", "--config"])
        .arg(&cfg_path)
        .args(["--dry-run", "--json"])
        .output()
        .unwrap();
    assert!(dry.status.success());
    let dry_json: Value = serde_json::from_slice(&dry.stdout).unwrap();
    assert_eq!(dry_json["state_persisted"], false);
    assert_eq!(dry_json["alerts"]["notify"].as_array().unwrap().len(), 1);
    assert!(!state_path.exists());

    // Live check with --exit-code returns 2 when alert fires, and persists state
    let first = Command::new(bin())
        .args(["check", "--config"])
        .arg(&cfg_path)
        .args(["--json", "--exit-code"])
        .output()
        .unwrap();
    assert_eq!(first.status.code(), Some(2));
    assert!(state_path.exists());

    // Immediate second check is suppressed by cooldown -> exit code 0
    let second = Command::new(bin())
        .args(["check", "--config"])
        .arg(&cfg_path)
        .args(["--json", "--exit-code"])
        .output()
        .unwrap();
    assert_eq!(second.status.code(), Some(0));
    let second_json: Value = serde_json::from_slice(&second.stdout).unwrap();
    assert_eq!(second_json["alerts"]["suppressed"].as_array().unwrap().len(), 1);
}
