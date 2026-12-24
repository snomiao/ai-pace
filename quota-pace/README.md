# quota-pace

A config-driven Rust library and CLI for tracking AI subscription and expiring API credit consumption against an even-pace diagonal, with per-pool rollups, earliest-reset visibility, and stateful alert hysteresis.

## What it solves

Weekly AI subscriptions and expiring prepaid API credit grants fail in two opposite ways:
- **Too fast**: burning through a weekly allowance days before reset, leaving work stalled.
- **Too slow**: leaving paid capacity or expiring promotional credits unused at reset/expiry.

`quota-pace` normalizes multiple providers into a single linear pace model (`used%` vs `even%`), detects `fast`, `slow`, and `no_data` conditions, suppresses boundary chatter with hysteresis and repeat cooldowns, and emits a single cleared notification when a condition resolves.

## Supported providers

All accounts and credentials are supplied via your JSON/TOML config file or environment variables—nothing is hardcoded.

| `type` | Source | Mechanism |
| --- | --- | --- |
| `claude_oauth` | Claude weekly subscription | Reads `claudeAiOauth.accessToken` from a credentials file or env var; queries `GET https://api.anthropic.com/api/oauth/usage` (with `anthropic-beta: oauth-2025-04-20`) or parses `anthropic-ratelimit-unified-7d-*` response headers. |
| `claude_accounts_json` | Multi-account Claude JSON CLI / snapshot | Runs a configured CLI command or reads a JSON file emitting `accounts[]` with `usage.sevenDay.{pct, resetsAt, countdown}`, `lastGoodUsage` fallback, `api_key` skipping, and countdown-based reset recovery. |
| `claude_api_credits` | Claude Console prepaid / promotional credits | Polls `GET https://platform.claude.com/api/organizations/{org_id}/prepaid/credits` over HTTPS with a `sessionKey` cookie read from an owner-only file or env var; atomically persists rotated `Set-Cookie` values with `0600` permissions. Paces each unexpired tranche over its own `granted_at -> expires_at` window. |
| `claude_credits_file` | Cached credits snapshot JSON | Reads a pre-fetched credits JSON file with configurable `max_age_hours` and optional pause marker file. |
| `codex_api` | Codex weekly subscription (live) | Reads `tokens.access_token` / `tokens.account_id` from `<codex_home>/auth.json` or env vars; queries `GET https://chatgpt.com/backend-api/wham/usage` and selects the 7-day (`604800s`) window from `primary_window` or `secondary_window`. |
| `codex_sessions` | Codex weekly subscription (offline) | Scans `<codex_home>/sessions/**/rollout-*.jsonl` for the newest `payload.rate_limits` snapshot without making network requests; automatically rolls past resets to `0%`. |
| `cli_tsv` | Gemini / CLI tab-separated quota | Runs a configured CLI command (such as `agy usage`) or reads a file with `<model_group>\t<limit_kind>\t<pct>%\t<reset_iso8601>` rows, converting remaining percentage to used percentage when `is_remaining = true`. |
| `static_meter` | Static reading | Inline meter definition useful for tests, demos, or custom adapters. |

## Even-pace math

For each meter with window length $W$ hours (default `168.0` for weekly plans, or `expires_at - granted_at` for expiring credit grants):

- `remaining_hours = max(reset_at - now, 0)`
- `elapsed_hours = clamp(W - remaining_hours, 0, W)`
- `even_pct = (elapsed_hours / W) * 100`
- `delta_pct = used_pct - even_pct`

Rules:
- **Warmup suppression**: while `elapsed_hours < warmup_hours` (default `6.0`), the meter is reported as `warmup` and does not trigger pace alerts.
- **Tolerance band**: `delta_pct > +band_pct` is `fast`; `delta_pct < -band_pct` is `slow` (default `±10.0` percentage points).
- **Projections**:
  - When `fast`, computes linear run-out ETA (`projected_runout_at`) and `max_daily_pct_to_last` to reach reset.
  - When `slow`, computes `remaining_unused_pct` (`100 - used_pct`) and `projected_unused_at_reset_pct` at the current average burn rate.
- **Rollups**:
  - Per-pool subtotals compute arithmetic mean `used%`, mean `even%`, `delta%`, worst freshness across accounts, and pool `earliest_reset_at`.
  - Root report surfaces the single fleet-wide `earliest_reset` across all readable meters.

## Alert state & hysteresis

`quota-pace check` maintains a small atomic JSON state file (`--state` or `state_path`):
- **Hysteresis (`clear_band_pct`, default `2.0`)**: an alert triggered above `±band_pct` remains active until `|delta_pct| <= band_pct - clear_band_pct`, preventing flapping near the threshold. Set `clear_band_pct = 0.0` for a hard cutoff.
- **Debounce (`min_consecutive_runs`, default `1`)**: optionally require an alert condition to persist across multiple consecutive runs before notifying.
- **Repeat cooldown (`repeat_interval_secs`, default `21600` / 6h)**: active alerts repeat at most once per cooldown interval.
- **Cleared notice**: when an active alert resolves, one `cleared` event is emitted and the key is removed from state.

## Build & test

```sh
cd quota-pace
cargo build --release
cargo test
cargo clippy --all-targets -- -D warnings
```

All unit and integration tests run 100% offline with synthetic fixtures and mock HTTP clients.

## CLI usage

```sh
# Print a starter config template (json or toml)
quota-pace init --format toml > pace.toml

# Render a per-pool fleet summary
quota-pace summary --config pace.toml
quota-pace summary --config pace.toml --json

# Run stateful alert check (dry-run does not modify state)
quota-pace check --config pace.toml --dry-run
quota-pace check --config pace.toml --state ~/.local/state/quota-pace/state.json --exit-code
quota-pace check --config pace.toml --json
```

When `--exit-code` is passed to `check`, the process exits with code `2` if any alert is newly fired or repeated, and `0` otherwise.

## Integration with the root `ai-pace` crate

`quota-pace` is structured as a self-contained crate inside `quota-pace/` so it can be used standalone or wired into the root `ai-pace` workspace without file conflicts:
1. Add `[workspace] members = [".", "quota-pace"]` (or `quota-pace = { path = "quota-pace" }`) to the root `Cargo.toml`.
2. Call `quota_pace::providers::collect_all`, `quota_pace::pace::evaluate_report`, and `quota_pace::alert::evaluate_alerts` directly from a subcommand or background loop.
