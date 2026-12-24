use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// A single raw quota measurement collected from a provider.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MeterReading {
    /// Stable unique identifier used for alert keys and deduplication.
    pub key: String,
    /// Logical vendor/pool grouping (e.g. "claude", "claude_api", "codex", "gemini").
    pub pool: String,
    /// Human-readable label shown in summaries and alerts.
    pub label: String,
    /// Percentage of the quota window already consumed (typically 0.0..=100.0).
    pub used_pct: f64,
    /// UTC timestamp when this quota window resets or expires.
    pub reset_at: DateTime<Utc>,
    /// UTC timestamp when the reading was measured, if known.
    pub fetched_at: Option<DateTime<Utc>>,
    /// Total duration of the quota window in hours (168.0 for weekly windows,
    /// or grant-to-expiry duration for expiring prepaid credit tranches).
    pub window_hours: f64,
    /// Optional per-meter staleness threshold in hours. If `None`, the global
    /// default staleness threshold is used.
    pub stale_after_hours: Option<f64>,
    /// Optional provider-specific metadata (e.g. credit balance, plan name).
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub metadata: Map<String, Value>,
}

/// A source or account that could not be read.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReadError {
    pub key: String,
    pub pool: String,
    pub reason: String,
}

/// An entry intentionally skipped (for example, an API-key slot without a weekly cap).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SkippedEntry {
    pub key: String,
    pub pool: String,
    pub reason: String,
}

/// Combined output of polling all configured quota sources.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct CollectionResult {
    pub meters: Vec<MeterReading>,
    pub errors: Vec<ReadError>,
    pub skipped: Vec<SkippedEntry>,
}

/// Freshness classification of a measurement timestamp.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Freshness {
    Fresh { age_hours: f64 },
    Stale { age_hours: f64 },
    Unknown,
}

impl Freshness {
    pub fn is_problem(&self) -> bool {
        !matches!(self, Freshness::Fresh { .. })
    }
}

/// Pace status relative to the even-pace diagonal and configured tolerance band.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PaceStatus {
    /// Elapsed window duration is still inside the warmup period.
    Warmup,
    /// Within `±band_pct` of the linear even pace.
    OnTrack,
    /// Consumption exceeds `even_pct + band_pct`.
    Fast,
    /// Consumption trails `even_pct - band_pct`.
    Slow,
}

/// Evaluated pace metrics for a single meter.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MeterEvaluation {
    pub key: String,
    pub pool: String,
    pub label: String,
    pub used_pct: f64,
    pub even_pct: f64,
    pub delta_pct: f64,
    pub window_hours: f64,
    pub elapsed_hours: f64,
    pub remaining_hours: f64,
    pub reset_at: DateTime<Utc>,
    pub fetched_at: Option<DateTime<Utc>>,
    pub freshness: Freshness,
    pub status: PaceStatus,
    /// Projected total usage (%) at reset assuming the current window-average burn rate.
    pub projected_at_reset_pct: Option<f64>,
    /// Projected UTC timestamp when 100% would be reached, if earlier than `reset_at`.
    pub projected_runout_at: Option<DateTime<Utc>>,
    /// Maximum daily usage (% per 24h) to last until `reset_at`.
    pub max_daily_pct_to_last: Option<f64>,
    /// Percentage still unused right now (`max(100 - used_pct, 0)`).
    pub remaining_unused_pct: f64,
    /// Projected unused percentage at `reset_at` at the current average burn rate.
    pub projected_unused_at_reset_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub metadata: Map<String, Value>,
}

/// Aggregated subtotal for one vendor/pool.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PoolSummary {
    pub pool: String,
    pub display_name: String,
    pub count: usize,
    pub mean_used_pct: f64,
    pub mean_even_pct: f64,
    pub delta_pct: f64,
    pub status: PaceStatus,
    pub earliest_reset_at: DateTime<Utc>,
    pub earliest_reset_remaining_hours: f64,
    pub freshness: Freshness,
    pub meters: Vec<MeterEvaluation>,
}

/// Earliest upcoming reset across the entire fleet.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct EarliestReset {
    pub key: String,
    pub pool: String,
    pub label: String,
    pub reset_at: DateTime<Utc>,
    pub remaining_hours: f64,
}

/// Complete evaluated pace report across all pools and sources.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PaceReport {
    pub evaluated_at: DateTime<Utc>,
    pub band_pct: f64,
    pub warmup_hours: f64,
    pub earliest_reset: Option<EarliestReset>,
    pub pools: Vec<PoolSummary>,
    pub errors: Vec<ReadError>,
    pub skipped: Vec<SkippedEntry>,
    pub attention_reasons: Vec<String>,
}
