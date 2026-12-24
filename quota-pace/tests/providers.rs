use anyhow::{anyhow, Result};
use chrono::{Duration, TimeZone, Utc};
use quota_pace::config::{
    ClaudeAccountsJsonSource, ClaudeApiCreditsSource, ClaudeCreditsFileSource, ClaudeOauthSource,
    CliTsvSource, CodexApiSource, CodexSessionsSource, PaceConfig, SourceConfig,
};
use quota_pace::http::{HttpClient, HttpRequest, HttpResponse};
use quota_pace::providers::{collect_all, parse_countdown};
use std::collections::HashMap;
use std::fs;
use std::sync::Mutex;
use tempfile::TempDir;

struct MockHttp {
    responses: HashMap<String, HttpResponse>,
    recorded: Mutex<Vec<HttpRequest>>,
}

impl MockHttp {
    fn new(pairs: Vec<(&str, HttpResponse)>) -> Self {
        Self {
            responses: pairs
                .into_iter()
                .map(|(k, v)| (k.to_string(), v))
                .collect(),
            recorded: Mutex::new(Vec::new()),
        }
    }
}

impl HttpClient for MockHttp {
    fn get(&self, req: &HttpRequest) -> Result<HttpResponse> {
        self.recorded.lock().unwrap().push(req.clone());
        self.responses
            .get(&req.url)
            .cloned()
            .ok_or_else(|| anyhow!("unexpected URL {}", req.url))
    }
}

fn now_utc() -> chrono::DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 12, 24, 12, 0, 0).unwrap()
}

#[test]
fn parse_countdown_variants() {
    assert_eq!(
        parse_countdown("3d 4h 15m"),
        Some(Duration::days(3) + Duration::hours(4) + Duration::minutes(15))
    );
    assert_eq!(parse_countdown("12h"), Some(Duration::hours(12)));
    assert_eq!(parse_countdown("45m"), Some(Duration::minutes(45)));
    assert_eq!(parse_countdown(""), None);
    assert_eq!(parse_countdown("bogus"), None);
}

#[test]
fn claude_oauth_json_and_unified_headers_and_401() {
    let dir = TempDir::new().unwrap();
    let creds_path = dir.path().join("creds.json");
    fs::write(
        &creds_path,
        r#"{"claudeAiOauth":{"accessToken":"synthetic-oauth-token-1"}}"#,
    )
    .unwrap();

    let http = MockHttp::new(vec![
        (
            "https://mock.example.com/oauth/json",
            HttpResponse {
                status: 200,
                headers: vec![],
                body: r#"{
                    "five_hour": {"utilization": 18.0, "resets_at": "2026-12-24T15:00:00Z"},
                    "seven_day": {"utilization": 42.5, "resets_at": "2026-12-28T12:00:00Z"}
                }"#
                .to_string(),
            },
        ),
        (
            "https://mock.example.com/oauth/headers",
            HttpResponse {
                status: 200,
                headers: vec![
                    ("anthropic-ratelimit-unified-7d-utilization".into(), "0.615".into()),
                    ("anthropic-ratelimit-unified-7d-reset".into(), "1798459200".into()),
                ],
                body: "{}".to_string(),
            },
        ),
        (
            "https://mock.example.com/oauth/expired",
            HttpResponse {
                status: 401,
                headers: vec![],
                body: "unauthorized".to_string(),
            },
        ),
    ]);

    let cfg = PaceConfig {
        sources: vec![
            SourceConfig::ClaudeOauth(ClaudeOauthSource {
                id: "json-acct".into(),
                label: Some("Claude JSON".into()),
                pool: "claude".into(),
                credentials_path: Some(creds_path.clone()),
                access_token_env: None,
                endpoint: "https://mock.example.com/oauth/json".into(),
                window_hours: None,
                stale_after_hours: None,
            }),
            SourceConfig::ClaudeOauth(ClaudeOauthSource {
                id: "hdr-acct".into(),
                label: Some("Claude Headers".into()),
                pool: "claude".into(),
                credentials_path: Some(creds_path.clone()),
                access_token_env: None,
                endpoint: "https://mock.example.com/oauth/headers".into(),
                window_hours: None,
                stale_after_hours: None,
            }),
            SourceConfig::ClaudeOauth(ClaudeOauthSource {
                id: "bad-acct".into(),
                label: None,
                pool: "claude".into(),
                credentials_path: Some(creds_path),
                access_token_env: None,
                endpoint: "https://mock.example.com/oauth/expired".into(),
                window_hours: None,
                stale_after_hours: None,
            }),
        ],
        ..Default::default()
    };

    let res = collect_all(&cfg, &http, now_utc());
    assert_eq!(res.meters.len(), 2);
    assert_eq!(res.meters[0].used_pct, 42.5);
    assert_eq!(res.meters[0].metadata.get("five_hour_pct").unwrap(), 18.0);
    assert_eq!(res.meters[1].used_pct, 61.5);
    assert_eq!(res.errors.len(), 1);
    assert_eq!(res.errors[0].key, "claude:bad-acct");
    assert!(res.errors[0].reason.contains("401"));
}

#[test]
fn claude_accounts_json_fallback_countdown_skip_and_exclude() {
    let dir = TempDir::new().unwrap();
    let snap_path = dir.path().join("accounts.json");
    fs::write(
        &snap_path,
        r#"{
          "accounts": [
            {
              "email": "alice@example.com",
              "organizationName": "Acme",
              "usageStatus": "ok",
              "usageFetchedAt": "2026-12-24T11:45:00Z",
              "usage": {
                "sevenDay": { "pct": 38, "resetsAt": "2026-12-29T00:00:00Z" }
              }
            },
            {
              "email": "bob@example.com",
              "organizationName": "",
              "usageStatus": "unavailable",
              "usage": null,
              "lastGoodFetchedAt": "2026-12-24T08:00:00Z",
              "lastGoodUsage": {
                "sevenDay": { "pct": 52, "countdown": "2d 6h" }
              }
            },
            {
              "email": "apikey@example.com",
              "usageStatus": "api_key",
              "usage": null
            },
            {
              "email": "ignored-bot@example.com",
              "usageStatus": "ok",
              "usageFetchedAt": "2026-12-24T11:45:00Z",
              "usage": { "sevenDay": { "pct": 10, "resetsAt": "2026-12-29T00:00:00Z" } }
            },
            {
              "email": "broken@example.com",
              "usageStatus": "unavailable",
              "usageError": "http-429",
              "usage": null
            }
          ]
        }"#,
    )
    .unwrap();

    let cfg = PaceConfig {
        sources: vec![SourceConfig::ClaudeAccountsJson(ClaudeAccountsJsonSource {
            id: "pool".into(),
            pool: "claude".into(),
            command: None,
            file_path: Some(snap_path),
            exclude_patterns: vec!["ignored-bot@".into()],
            report_unreadable_accounts: true,
            timeout_secs: 10,
            window_hours: None,
            stale_after_hours: None,
        })],
        ..Default::default()
    };

    let http = MockHttp::new(vec![]);
    let res = collect_all(&cfg, &http, now_utc());
    assert_eq!(res.meters.len(), 2);
    assert_eq!(res.meters[0].label, "Claude (alice@example.com org)");
    assert_eq!(res.meters[0].used_pct, 38.0);
    assert_eq!(res.meters[1].label, "Claude (bob@example.com personal)");
    assert_eq!(res.meters[1].used_pct, 52.0);
    // 2026-12-24T08:00Z + 2d 6h = 2026-12-26T14:00Z
    assert_eq!(
        res.meters[1].reset_at,
        Utc.with_ymd_and_hms(2026, 12, 26, 14, 0, 0).unwrap()
    );
    assert_eq!(res.skipped.len(), 1);
    assert_eq!(res.errors.len(), 1);
    assert!(res.errors[0].reason.contains("http-429"));
}

#[test]
fn claude_api_credits_live_tranches_and_cookie_rotation() {
    let dir = TempDir::new().unwrap();
    let cookie_path = dir.path().join("primary.sessionKey");
    fs::write(&cookie_path, "initial-session-cookie").unwrap();

    let url = "https://mock.example.com/api/organizations/org_example_primary/prepaid/credits";
    let http = MockHttp::new(vec![(
        url,
        HttpResponse {
            status: 200,
            headers: vec![(
                "Set-Cookie".into(),
                "sessionKey=rotated-session-cookie; Path=/; HttpOnly; Secure".into(),
            )],
            body: r#"{
                "amount": 15000,
                "promo_tranches": [
                    {
                        "name": "Starter Promo",
                        "granted_amount_minor_units": 20000,
                        "remaining_amount_minor_units": 15000,
                        "granted_at": "2026-12-01T00:00:00Z",
                        "shown_expires_at": "2026-12-31T00:00:00Z"
                    },
                    {
                        "name": "Expired Promo",
                        "granted_amount_minor_units": 5000,
                        "remaining_amount_minor_units": 1000,
                        "granted_at": "2026-11-01T00:00:00Z",
                        "expires_at": "2026-12-01T00:00:00Z"
                    }
                ]
            }"#
            .to_string(),
        },
    )]);

    let cfg = PaceConfig {
        sources: vec![SourceConfig::ClaudeApiCredits(ClaudeApiCreditsSource {
            id: "acct1".into(),
            label: Some("Claude API acct1".into()),
            pool: "claude_api".into(),
            org_id: Some("org_example_primary".into()),
            org_id_file: None,
            org_id_env: None,
            session_key_file: Some(cookie_path.clone()),
            session_key_env: None,
            persist_rotated_cookie: true,
            base_url: "https://mock.example.com".into(),
            stale_after_hours: Some(13.0),
        })],
        ..Default::default()
    };

    let res = collect_all(&cfg, &http, now_utc());
    assert!(res.errors.is_empty());
    assert_eq!(res.meters.len(), 1);
    assert_eq!(res.meters[0].used_pct, 25.0);
    assert_eq!(res.meters[0].window_hours, 720.0);
    assert!(res.meters[0].label.contains("$150.00 left of $200"));
    // Verify cookie rotation persisted atomically.
    assert_eq!(fs::read_to_string(&cookie_path).unwrap(), "rotated-session-cookie");
}

#[test]
fn claude_credits_file_staleness_and_pause_marker() {
    let dir = TempDir::new().unwrap();
    let credits_path = dir.path().join("credits.json");
    let pause_path = dir.path().join("PAUSE_ALL");
    fs::write(
        &credits_path,
        r#"{
          "checked": "2026-12-23T18:00:00Z",
          "accounts": {
            "primary": {
              "grants": [
                {
                  "name": "Promo A",
                  "total": 100.0,
                  "left": 60.0,
                  "granted": "2026-12-01T00:00:00Z",
                  "expires": "2026-12-31T00:00:00Z"
                }
              ]
            },
            "secondary": {
              "error": "HTTP 401: cookie expired"
            }
          }
        }"#,
    )
    .unwrap();

    let cfg = PaceConfig {
        sources: vec![SourceConfig::ClaudeCreditsFile(ClaudeCreditsFileSource {
            id: "cached".into(),
            pool: "claude_api".into(),
            path: credits_path,
            max_age_hours: 13.0,
            pause_file: Some(pause_path.clone()),
        })],
        ..Default::default()
    };

    let http = MockHttp::new(vec![]);
    // 18h old (> 13h) -> emits snapshot age error + secondary account error.
    let res1 = collect_all(&cfg, &http, now_utc());
    assert_eq!(res1.meters.len(), 1);
    assert_eq!(res1.meters[0].used_pct, 40.0);
    assert_eq!(res1.errors.len(), 2);

    // Create pause marker -> suppresses snapshot age error while keeping account error.
    fs::write(&pause_path, "paused").unwrap();
    let res2 = collect_all(&cfg, &http, now_utc());
    assert_eq!(res2.meters.len(), 1);
    assert_eq!(res2.errors.len(), 1);
    assert_eq!(res2.errors[0].key, "claude_api:secondary");
}

#[test]
fn codex_api_selects_weekly_secondary_window_and_rejects_missing_weekly() {
    let dir = TempDir::new().unwrap();
    let home = dir.path().join("codex-home");
    fs::create_dir_all(&home).unwrap();
    fs::write(
        home.join("auth.json"),
        r#"{"tokens":{"access_token":"synthetic-codex-token","account_id":"acct_example_1"}}"#,
    )
    .unwrap();

    let reset_ts = Utc.with_ymd_and_hms(2026, 12, 29, 0, 0, 0).unwrap().timestamp();
    let http = MockHttp::new(vec![
        (
            "https://mock.example.com/wham/plus",
            HttpResponse {
                status: 200,
                headers: vec![],
                body: format!(
                    r#"{{
                      "email": "user@example.com",
                      "plan_type": "plus",
                      "rate_limit": {{
                        "primary_window": {{ "limit_window_seconds": 18000, "used_percent": 15, "reset_at": {reset_ts} }},
                        "secondary_window": {{ "limit_window_seconds": 604800, "used_percent": 63.5, "reset_at": {reset_ts} }}
                      }}
                    }}"#
                ),
            },
        ),
        (
            "https://mock.example.com/wham/no-weekly",
            HttpResponse {
                status: 200,
                headers: vec![],
                body: format!(
                    r#"{{
                      "rate_limit": {{
                        "primary_window": {{ "limit_window_seconds": 18000, "used_percent": 10, "reset_at": {reset_ts} }}
                      }}
                    }}"#
                ),
            },
        ),
    ]);

    let cfg = PaceConfig {
        sources: vec![
            SourceConfig::CodexApi(CodexApiSource {
                id: "plus".into(),
                label: None,
                pool: "codex".into(),
                codex_home: Some(home.clone()),
                access_token_env: None,
                account_id_env: None,
                endpoint: "https://mock.example.com/wham/plus".into(),
                window_seconds: 604_800,
                stale_after_hours: None,
            }),
            SourceConfig::CodexApi(CodexApiSource {
                id: "short".into(),
                label: None,
                pool: "codex".into(),
                codex_home: Some(home),
                access_token_env: None,
                account_id_env: None,
                endpoint: "https://mock.example.com/wham/no-weekly".into(),
                window_seconds: 604_800,
                stale_after_hours: None,
            }),
        ],
        ..Default::default()
    };

    let res = collect_all(&cfg, &http, now_utc());
    assert_eq!(res.meters.len(), 1);
    assert_eq!(res.meters[0].label, "codex (user@example.com)");
    assert_eq!(res.meters[0].used_pct, 63.5);
    assert_eq!(res.meters[0].window_hours, 168.0);
    assert_eq!(res.errors.len(), 1);
    assert!(res.errors[0].reason.contains("weekly window not found"));
}

#[test]
fn codex_sessions_offline_scanner_and_elapsed_reset() {
    let dir = TempDir::new().unwrap();
    let sess_dir = dir.path().join("sessions/2026/12/24");
    fs::create_dir_all(&sess_dir).unwrap();

    let future_reset = Utc.with_ymd_and_hms(2026, 12, 28, 12, 0, 0).unwrap().timestamp();
    let past_reset = Utc.with_ymd_and_hms(2026, 12, 24, 10, 0, 0).unwrap().timestamp();

    let line1 = format!(
        r#"{{"timestamp":"2026-12-24T09:00:00Z","payload":{{"rate_limits":{{"limit_id":"codex","plan_type":"pro","primary":{{"used_percent":40.0,"resets_at":{future_reset},"window_minutes":10080}}}}}}}}"#
    );
    let line2 = format!(
        r#"{{"timestamp":"2026-12-24T11:30:00Z","payload":{{"rate_limits":{{"limit_id":"codex","plan_type":"pro","primary":{{"used_percent":48.0,"resets_at":{future_reset},"window_minutes":10080}}}}}}}}"#
    );
    fs::write(sess_dir.join("rollout-001.jsonl"), format!("{line1}\n{line2}\n")).unwrap();

    let dir_reset = TempDir::new().unwrap();
    let sess_dir2 = dir_reset.path().join("sessions");
    fs::create_dir_all(&sess_dir2).unwrap();
    fs::write(
        sess_dir2.join("rollout-002.jsonl"),
        format!(
            r#"{{"timestamp":"2026-12-24T08:00:00Z","payload":{{"rate_limits":{{"limit_id":"codex","primary":{{"used_percent":92.0,"resets_at":{past_reset},"window_minutes":10080}}}}}}}}"#
        ),
    )
    .unwrap();

    let cfg = PaceConfig {
        sources: vec![
            SourceConfig::CodexSessions(CodexSessionsSource {
                id: "active".into(),
                label: Some("Codex Offline".into()),
                pool: "codex".into(),
                codex_home: dir.path().to_path_buf(),
                scan_days: 8,
                limit_id: "codex".into(),
                stale_after_hours: 6.0,
            }),
            SourceConfig::CodexSessions(CodexSessionsSource {
                id: "rolled".into(),
                label: Some("Codex Rolled".into()),
                pool: "codex".into(),
                codex_home: dir_reset.path().to_path_buf(),
                scan_days: 8,
                limit_id: "codex".into(),
                stale_after_hours: 6.0,
            }),
        ],
        ..Default::default()
    };

    let http = MockHttp::new(vec![]);
    let res = collect_all(&cfg, &http, now_utc());
    assert!(res.errors.is_empty());
    assert_eq!(res.meters.len(), 2);
    assert_eq!(res.meters[0].used_pct, 48.0);
    // Elapsed reset resets usage to 0%.
    assert_eq!(res.meters[1].used_pct, 0.0);
    assert_eq!(
        res.meters[1].metadata.get("window_reset_elapsed").unwrap(),
        true
    );
}

#[test]
fn cli_tsv_parses_remaining_percent_into_used_percent() {
    let dir = TempDir::new().unwrap();
    let tsv_path = dir.path().join("usage.tsv");
    fs::write(
        &tsv_path,
        concat!(
            "Gemini Models\tWeekly Limit Remaining\t80%\t2026-12-29T08:00:00Z\n",
            "Gemini Models\tFive Hour Limit Remaining\t89%\t2026-12-24T14:00:00Z\n",
            "Other Models\tWeekly Limit Remaining\t50%\t2026-12-29T07:00:00Z\n",
        ),
    )
    .unwrap();

    let cfg = PaceConfig {
        sources: vec![SourceConfig::CliTsv(CliTsvSource {
            id: "primary".into(),
            label: Some("Gemini (primary@example.com)".into()),
            pool: "gemini".into(),
            command: None,
            file_path: Some(tsv_path),
            model_prefix: "Gemini".into(),
            limit_kind: "Weekly Limit Remaining".into(),
            is_remaining: true,
            timeout_secs: 10,
            window_hours: None,
            stale_after_hours: None,
        })],
        ..Default::default()
    };

    let http = MockHttp::new(vec![]);
    let res = collect_all(&cfg, &http, now_utc());
    assert!(res.errors.is_empty());
    assert_eq!(res.meters.len(), 1);
    assert_eq!(res.meters[0].used_pct, 20.0);
    assert_eq!(
        res.meters[0].reset_at,
        Utc.with_ymd_and_hms(2026, 12, 29, 8, 0, 0).unwrap()
    );
}
