use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

pub const DEFAULT_BAND_PCT: f64 = 10.0;
pub const DEFAULT_CLEAR_BAND_PCT: f64 = 2.0;
pub const DEFAULT_WARMUP_HOURS: f64 = 6.0;
pub const DEFAULT_WINDOW_HOURS: f64 = 168.0;
pub const DEFAULT_STALE_AFTER_HOURS: f64 = 1.0;
pub const DEFAULT_REPEAT_INTERVAL_SECS: u64 = 6 * 3600;
pub const DEFAULT_MIN_CONSECUTIVE_RUNS: u32 = 1;
pub const DEFAULT_HTTP_TIMEOUT_SECS: u64 = 30;
pub const DEFAULT_CMD_TIMEOUT_SECS: u64 = 90;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PaceConfig {
    /// Deviation threshold (percentage points) from linear even pace before alerting.
    #[serde(default = "default_band_pct")]
    pub band_pct: f64,

    /// Hysteresis margin (percentage points). Once a fast/slow alert is active, it stays
    /// active until `|delta_pct| <= band_pct - clear_band_pct`. Set to `0.0` to disable.
    #[serde(default = "default_clear_band_pct")]
    pub clear_band_pct: f64,

    /// Minimum elapsed hours in a window before pace alerts are evaluated.
    #[serde(default = "default_warmup_hours")]
    pub warmup_hours: f64,

    /// Default quota window duration in hours (168h = 7 days).
    #[serde(default = "default_window_hours")]
    pub default_window_hours: f64,

    /// Default staleness threshold in hours for subscription meters.
    #[serde(default = "default_stale_after_hours")]
    pub default_stale_after_hours: f64,

    /// Minimum seconds between repeated notifications for the same active alert key.
    #[serde(default = "default_repeat_interval_secs")]
    pub repeat_interval_secs: u64,

    /// Consecutive runs an alert must persist before firing (1 = fire immediately).
    #[serde(default = "default_min_consecutive_runs")]
    pub min_consecutive_runs: u32,

    /// HTTP request timeout in seconds for network providers.
    #[serde(default = "default_http_timeout_secs")]
    pub http_timeout_secs: u64,

    /// Optional persisted state file path for alert deduplication and hysteresis.
    #[serde(default)]
    pub state_path: Option<PathBuf>,

    /// Display timezone offset in minutes from UTC (e.g. 0 for UTC, 540 for UTC+9).
    #[serde(default)]
    pub timezone_offset_minutes: i32,

    /// Optional display-name overrides keyed by pool name.
    #[serde(default)]
    pub pool_names: BTreeMap<String, String>,

    /// Configured quota sources.
    #[serde(default)]
    pub sources: Vec<SourceConfig>,
}

impl Default for PaceConfig {
    fn default() -> Self {
        Self {
            band_pct: default_band_pct(),
            clear_band_pct: default_clear_band_pct(),
            warmup_hours: default_warmup_hours(),
            default_window_hours: default_window_hours(),
            default_stale_after_hours: default_stale_after_hours(),
            repeat_interval_secs: default_repeat_interval_secs(),
            min_consecutive_runs: default_min_consecutive_runs(),
            http_timeout_secs: default_http_timeout_secs(),
            state_path: None,
            timezone_offset_minutes: 0,
            pool_names: BTreeMap::new(),
            sources: Vec::new(),
        }
    }
}

impl PaceConfig {
    /// Load configuration from a `.json` or `.toml` file.
    pub fn from_path(path: &Path) -> Result<Self> {
        let raw = fs::read_to_string(path)
            .with_context(|| format!("failed to read config file {}", path.display()))?;
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase);
        match ext.as_deref() {
            Some("toml") => Self::from_toml_str(&raw),
            Some("json") => Self::from_json_str(&raw),
            _ => Self::from_json_str(&raw).or_else(|_| Self::from_toml_str(&raw)),
        }
        .with_context(|| format!("failed to parse config file {}", path.display()))
    }

    pub fn from_json_str(raw: &str) -> Result<Self> {
        let cfg: Self = serde_json::from_str(raw)?;
        cfg.validate()?;
        Ok(cfg)
    }

    pub fn from_toml_str(raw: &str) -> Result<Self> {
        let cfg: Self = toml::from_str(raw)?;
        cfg.validate()?;
        Ok(cfg)
    }

    pub fn validate(&self) -> Result<()> {
        if !self.band_pct.is_finite() || self.band_pct <= 0.0 || self.band_pct >= 100.0 {
            bail!("band_pct must be between 0 and 100 (got {})", self.band_pct);
        }
        if !self.clear_band_pct.is_finite()
            || self.clear_band_pct < 0.0
            || self.clear_band_pct >= self.band_pct
        {
            bail!(
                "clear_band_pct must be in [0, band_pct) (got {} vs band {})",
                self.clear_band_pct,
                self.band_pct
            );
        }
        if !self.warmup_hours.is_finite() || self.warmup_hours < 0.0 {
            bail!("warmup_hours must be non-negative");
        }
        if !self.default_window_hours.is_finite() || self.default_window_hours <= 0.0 {
            bail!("default_window_hours must be positive");
        }
        if !self.default_stale_after_hours.is_finite() || self.default_stale_after_hours <= 0.0 {
            bail!("default_stale_after_hours must be positive");
        }
        if self.min_consecutive_runs == 0 {
            bail!("min_consecutive_runs must be at least 1");
        }
        Ok(())
    }

    /// Return a starter config with generic placeholder examples.
    pub fn starter_example() -> Self {
        let mut pool_names = BTreeMap::new();
        pool_names.insert("claude".to_string(), "Claude Subscription".to_string());
        pool_names.insert("claude_api".to_string(), "Claude API Credits".to_string());
        pool_names.insert("codex".to_string(), "Codex".to_string());
        pool_names.insert("gemini".to_string(), "Gemini".to_string());

        Self {
            band_pct: DEFAULT_BAND_PCT,
            clear_band_pct: DEFAULT_CLEAR_BAND_PCT,
            warmup_hours: DEFAULT_WARMUP_HOURS,
            default_window_hours: DEFAULT_WINDOW_HOURS,
            default_stale_after_hours: DEFAULT_STALE_AFTER_HOURS,
            repeat_interval_secs: DEFAULT_REPEAT_INTERVAL_SECS,
            min_consecutive_runs: DEFAULT_MIN_CONSECUTIVE_RUNS,
            http_timeout_secs: DEFAULT_HTTP_TIMEOUT_SECS,
            state_path: Some(PathBuf::from("~/.local/state/quota-pace/state.json")),
            timezone_offset_minutes: 0,
            pool_names,
            sources: vec![
                SourceConfig::ClaudeOauth(ClaudeOauthSource {
                    id: "primary".to_string(),
                    label: Some("Claude (primary@example.com)".to_string()),
                    pool: default_claude_pool(),
                    credentials_path: Some(PathBuf::from("~/.claude/.credentials.json")),
                    access_token_env: None,
                    endpoint: default_claude_oauth_endpoint(),
                    window_hours: None,
                    stale_after_hours: None,
                }),
                SourceConfig::ClaudeApiCredits(ClaudeApiCreditsSource {
                    id: "api-primary".to_string(),
                    label: Some("Claude API primary".to_string()),
                    pool: default_claude_api_pool(),
                    org_id: None,
                    org_id_file: Some(PathBuf::from("~/.config/quota-pace/claude-org-id")),
                    org_id_env: Some("CLAUDE_CONSOLE_ORG_ID".to_string()),
                    session_key_file: Some(PathBuf::from("~/.config/quota-pace/claude-session-key")),
                    session_key_env: Some("CLAUDE_CONSOLE_SESSION_KEY".to_string()),
                    persist_rotated_cookie: true,
                    base_url: default_claude_platform_base_url(),
                    stale_after_hours: Some(13.0),
                }),
                SourceConfig::CodexApi(CodexApiSource {
                    id: "primary".to_string(),
                    label: Some("Codex (primary@example.com)".to_string()),
                    pool: default_codex_pool(),
                    codex_home: Some(PathBuf::from("~/.codex")),
                    access_token_env: None,
                    account_id_env: None,
                    endpoint: default_codex_usage_endpoint(),
                    window_seconds: default_weekly_seconds(),
                    stale_after_hours: None,
                }),
                SourceConfig::CliTsv(CliTsvSource {
                    id: "gemini-primary".to_string(),
                    label: Some("Gemini (primary@example.com)".to_string()),
                    pool: default_gemini_pool(),
                    command: Some(vec!["agy".to_string(), "usage".to_string()]),
                    file_path: None,
                    model_prefix: default_gemini_prefix(),
                    limit_kind: default_weekly_limit_kind(),
                    is_remaining: true,
                    timeout_secs: default_cmd_timeout_secs(),
                    window_hours: None,
                    stale_after_hours: None,
                }),
            ],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SourceConfig {
    /// Direct Anthropic OAuth weekly usage API (`GET /api/oauth/usage`).
    ClaudeOauth(ClaudeOauthSource),
    /// External JSON CLI command or snapshot file listing Claude accounts and weekly windows.
    ClaudeAccountsJson(ClaudeAccountsJsonSource),
    /// Direct Claude Console prepaid/promotional credit tranches API with safe cookie rotation.
    ClaudeApiCredits(ClaudeApiCreditsSource),
    /// Cached JSON snapshot file of Claude Console credit tranches.
    ClaudeCreditsFile(ClaudeCreditsFileSource),
    /// Direct Codex usage API using `<codex_home>/auth.json` or env vars.
    CodexApi(CodexApiSource),
    /// Offline Codex rollout JSONL scanner (`<codex_home>/sessions/**/rollout-*.jsonl`).
    CodexSessions(CodexSessionsSource),
    /// CLI command (or file) emitting tab-separated quota rows (e.g. `agy usage`).
    CliTsv(CliTsvSource),
    /// Static inline meter reading (useful for tests, demos, or custom wrappers).
    StaticMeter(StaticMeterSource),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClaudeOauthSource {
    pub id: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default = "default_claude_pool")]
    pub pool: String,
    #[serde(default)]
    pub credentials_path: Option<PathBuf>,
    #[serde(default)]
    pub access_token_env: Option<String>,
    #[serde(default = "default_claude_oauth_endpoint")]
    pub endpoint: String,
    #[serde(default)]
    pub window_hours: Option<f64>,
    #[serde(default)]
    pub stale_after_hours: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClaudeAccountsJsonSource {
    pub id: String,
    #[serde(default = "default_claude_pool")]
    pub pool: String,
    /// Command and arguments emitting `{ "accounts": [...] }` on stdout.
    #[serde(default)]
    pub command: Option<Vec<String>>,
    /// Alternative JSON snapshot file path instead of running a command.
    #[serde(default)]
    pub file_path: Option<PathBuf>,
    /// Account email substrings to ignore.
    #[serde(default)]
    pub exclude_patterns: Vec<String>,
    /// Whether missing weekly measurements on individual accounts should raise read errors.
    #[serde(default = "default_true")]
    pub report_unreadable_accounts: bool,
    #[serde(default = "default_cmd_timeout_secs")]
    pub timeout_secs: u64,
    #[serde(default)]
    pub window_hours: Option<f64>,
    #[serde(default)]
    pub stale_after_hours: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClaudeApiCreditsSource {
    pub id: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default = "default_claude_api_pool")]
    pub pool: String,
    #[serde(default)]
    pub org_id: Option<String>,
    #[serde(default)]
    pub org_id_file: Option<PathBuf>,
    #[serde(default)]
    pub org_id_env: Option<String>,
    #[serde(default)]
    pub session_key_file: Option<PathBuf>,
    #[serde(default)]
    pub session_key_env: Option<String>,
    #[serde(default = "default_true")]
    pub persist_rotated_cookie: bool,
    #[serde(default = "default_claude_platform_base_url")]
    pub base_url: String,
    #[serde(default)]
    pub stale_after_hours: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClaudeCreditsFileSource {
    pub id: String,
    #[serde(default = "default_claude_api_pool")]
    pub pool: String,
    pub path: PathBuf,
    #[serde(default = "default_credits_max_age_hours")]
    pub max_age_hours: f64,
    /// Optional marker file; when present, stale file age errors are suppressed.
    #[serde(default)]
    pub pause_file: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodexApiSource {
    pub id: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default = "default_codex_pool")]
    pub pool: String,
    #[serde(default)]
    pub codex_home: Option<PathBuf>,
    #[serde(default)]
    pub access_token_env: Option<String>,
    #[serde(default)]
    pub account_id_env: Option<String>,
    #[serde(default = "default_codex_usage_endpoint")]
    pub endpoint: String,
    #[serde(default = "default_weekly_seconds")]
    pub window_seconds: u64,
    #[serde(default)]
    pub stale_after_hours: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodexSessionsSource {
    pub id: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default = "default_codex_pool")]
    pub pool: String,
    pub codex_home: PathBuf,
    #[serde(default = "default_codex_scan_days")]
    pub scan_days: u64,
    #[serde(default = "default_codex_limit_id")]
    pub limit_id: String,
    #[serde(default = "default_codex_stale_hours")]
    pub stale_after_hours: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CliTsvSource {
    pub id: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default = "default_gemini_pool")]
    pub pool: String,
    #[serde(default)]
    pub command: Option<Vec<String>>,
    #[serde(default)]
    pub file_path: Option<PathBuf>,
    #[serde(default = "default_gemini_prefix")]
    pub model_prefix: String,
    #[serde(default = "default_weekly_limit_kind")]
    pub limit_kind: String,
    /// When true, column 3 represents remaining percentage (`used = 100 - value`).
    #[serde(default = "default_true")]
    pub is_remaining: bool,
    #[serde(default = "default_cmd_timeout_secs")]
    pub timeout_secs: u64,
    #[serde(default)]
    pub window_hours: Option<f64>,
    #[serde(default)]
    pub stale_after_hours: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StaticMeterSource {
    pub key: String,
    pub pool: String,
    pub label: String,
    pub used_pct: f64,
    pub reset_at: String,
    #[serde(default)]
    pub fetched_at: Option<String>,
    #[serde(default)]
    pub window_hours: Option<f64>,
    #[serde(default)]
    pub stale_after_hours: Option<f64>,
}

/// Expand leading `~/` using the `HOME` environment variable.
pub fn expand_tilde(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix("~/") {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join(rest);
        }
    } else if raw == "~" {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home);
        }
    }
    path.to_path_buf()
}

fn default_band_pct() -> f64 {
    DEFAULT_BAND_PCT
}
fn default_clear_band_pct() -> f64 {
    DEFAULT_CLEAR_BAND_PCT
}
fn default_warmup_hours() -> f64 {
    DEFAULT_WARMUP_HOURS
}
fn default_window_hours() -> f64 {
    DEFAULT_WINDOW_HOURS
}
fn default_stale_after_hours() -> f64 {
    DEFAULT_STALE_AFTER_HOURS
}
fn default_repeat_interval_secs() -> u64 {
    DEFAULT_REPEAT_INTERVAL_SECS
}
fn default_min_consecutive_runs() -> u32 {
    DEFAULT_MIN_CONSECUTIVE_RUNS
}
fn default_http_timeout_secs() -> u64 {
    DEFAULT_HTTP_TIMEOUT_SECS
}
fn default_cmd_timeout_secs() -> u64 {
    DEFAULT_CMD_TIMEOUT_SECS
}
fn default_true() -> bool {
    true
}
fn default_claude_pool() -> String {
    "claude".to_string()
}
fn default_claude_api_pool() -> String {
    "claude_api".to_string()
}
fn default_codex_pool() -> String {
    "codex".to_string()
}
fn default_gemini_pool() -> String {
    "gemini".to_string()
}
fn default_claude_oauth_endpoint() -> String {
    "https://api.anthropic.com/api/oauth/usage".to_string()
}
fn default_claude_platform_base_url() -> String {
    "https://platform.claude.com".to_string()
}
fn default_codex_usage_endpoint() -> String {
    "https://chatgpt.com/backend-api/wham/usage".to_string()
}
fn default_weekly_seconds() -> u64 {
    604_800
}
fn default_credits_max_age_hours() -> f64 {
    13.0
}
fn default_codex_scan_days() -> u64 {
    8
}
fn default_codex_limit_id() -> String {
    "codex".to_string()
}
fn default_codex_stale_hours() -> f64 {
    6.0
}
fn default_gemini_prefix() -> String {
    "Gemini".to_string()
}
fn default_weekly_limit_kind() -> String {
    "Weekly Limit Remaining".to_string()
}
