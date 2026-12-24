pub mod claude_accounts;
pub mod claude_credits;
pub mod claude_oauth;
pub mod cli_tsv;
pub mod codex;

use crate::config::{PaceConfig, SourceConfig, StaticMeterSource};
use crate::http::HttpClient;
use crate::model::{CollectionResult, MeterReading, ReadError};
use anyhow::{anyhow, bail, Context, Result};
use chrono::{DateTime, Duration, Utc};
use serde_json::Map;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::Instant;

pub(crate) const AUTH_SCHEME: &str = "Bearer";

/// Collect quota readings from all configured sources.
pub fn collect_all(
    config: &PaceConfig,
    http: &dyn HttpClient,
    now: DateTime<Utc>,
) -> CollectionResult {
    let mut out = CollectionResult::default();
    for source in &config.sources {
        match source {
            SourceConfig::ClaudeOauth(src) => {
                claude_oauth::collect(src, config, http, now, &mut out);
            }
            SourceConfig::ClaudeAccountsJson(src) => {
                claude_accounts::collect(src, config, now, &mut out);
            }
            SourceConfig::ClaudeApiCredits(src) => {
                claude_credits::collect_live(src, config, http, now, &mut out);
            }
            SourceConfig::ClaudeCreditsFile(src) => {
                claude_credits::collect_file(src, now, &mut out);
            }
            SourceConfig::CodexApi(src) => {
                codex::collect_api(src, config, http, now, &mut out);
            }
            SourceConfig::CodexSessions(src) => {
                codex::collect_sessions(src, now, &mut out);
            }
            SourceConfig::CliTsv(src) => {
                cli_tsv::collect(src, config, now, &mut out);
            }
            SourceConfig::StaticMeter(src) => {
                collect_static(src, config, now, &mut out);
            }
        }
    }
    out
}

fn collect_static(
    src: &StaticMeterSource,
    config: &PaceConfig,
    now: DateTime<Utc>,
    out: &mut CollectionResult,
) {
    let reset_at = match parse_iso_utc(&src.reset_at) {
        Some(ts) => ts,
        None => {
            out.errors.push(ReadError {
                key: src.key.clone(),
                pool: src.pool.clone(),
                reason: format!("invalid reset_at timestamp: {}", src.reset_at),
            });
            return;
        }
    };
    let fetched_at = match &src.fetched_at {
        Some(raw) => match parse_iso_utc(raw) {
            Some(ts) => Some(ts),
            None => {
                out.errors.push(ReadError {
                    key: src.key.clone(),
                    pool: src.pool.clone(),
                    reason: format!("invalid fetched_at timestamp: {raw}"),
                });
                return;
            }
        },
        None => Some(now),
    };
    out.meters.push(MeterReading {
        key: src.key.clone(),
        pool: src.pool.clone(),
        label: src.label.clone(),
        used_pct: src.used_pct,
        reset_at,
        fetched_at,
        window_hours: src.window_hours.unwrap_or(config.default_window_hours),
        stale_after_hours: src.stale_after_hours,
        metadata: Map::new(),
    });
}

/// Parse an RFC 3339 / ISO-8601 timestamp with timezone offset into UTC.
pub fn parse_iso_utc(raw: &str) -> Option<DateTime<Utc>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    DateTime::parse_from_rfc3339(trimmed)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

/// Parse a compact countdown string such as `"3d 4h 15m"`, `"12h 30m"`, or `"45m"`.
pub fn parse_countdown(raw: &str) -> Option<Duration> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut total_secs: i64 = 0;
    let mut saw_any = false;
    let mut num_buf = String::new();

    for ch in trimmed.chars() {
        if ch.is_ascii_digit() {
            num_buf.push(ch);
        } else if ch.is_ascii_whitespace() {
            if !num_buf.is_empty() {
                return None;
            }
        } else if matches!(ch, 'd' | 'h' | 'm' | 's') {
            if num_buf.is_empty() {
                return None;
            }
            let value: i64 = num_buf.parse().ok()?;
            num_buf.clear();
            let mult = match ch {
                'd' => 86_400,
                'h' => 3_600,
                'm' => 60,
                's' => 1,
                _ => unreachable!(),
            };
            total_secs = total_secs.checked_add(value.checked_mul(mult)?)?;
            saw_any = true;
        } else {
            return None;
        }
    }

    if !num_buf.is_empty() || !saw_any {
        return None;
    }
    Some(Duration::seconds(total_secs))
}

/// Execute an external command with a wall-clock timeout and capture stdout.
pub fn run_command_capture(argv: &[String], timeout_secs: u64) -> Result<String> {
    let (program, args) = argv
        .split_first()
        .ok_or_else(|| anyhow!("command must contain at least one element"))?;

    let mut child = Command::new(program)
        .args(args)
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("failed to spawn command `{program}`"))?;

    let mut stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("failed to open stdout pipe for `{program}`"))?;
    let mut stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| anyhow!("failed to open stderr pipe for `{program}`"))?;

    let stdout_handle = thread::spawn(move || -> Result<Vec<u8>> {
        let mut buf = Vec::new();
        std::io::Read::read_to_end(&mut stdout_pipe, &mut buf)?;
        Ok(buf)
    });
    let stderr_handle = thread::spawn(move || -> Result<Vec<u8>> {
        let mut buf = Vec::new();
        std::io::Read::read_to_end(&mut stderr_pipe, &mut buf)?;
        Ok(buf)
    });

    let deadline = Instant::now() + std::time::Duration::from_secs(timeout_secs.max(1));
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            bail!("command `{program}` timed out after {timeout_secs}s");
        }
        thread::sleep(std::time::Duration::from_millis(25));
    };

    let stdout_bytes = stdout_handle
        .join()
        .map_err(|_| anyhow!("stdout reader panicked"))??;
    let stderr_bytes = stderr_handle
        .join()
        .map_err(|_| anyhow!("stderr reader panicked"))??;

    if !status.success() {
        let stderr = String::from_utf8_lossy(&stderr_bytes);
        let snippet: String = stderr.trim().chars().take(160).collect();
        bail!(
            "command `{program}` exited with status {}{}",
            status,
            if snippet.is_empty() {
                String::new()
            } else {
                format!(": {snippet}")
            }
        );
    }

    Ok(String::from_utf8_lossy(&stdout_bytes).into_owned())
}

/// Atomically persist a secret string with owner-only (`0600`) permissions on Unix.
pub fn atomic_write_secret(path: &Path, secret: &str) -> Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let tmp_path = path.with_extension("tmp");
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&tmp_path)
        .with_context(|| format!("failed to open temp file {}", tmp_path.display()))?;
    file.write_all(secret.as_bytes())?;
    file.sync_all()?;
    drop(file);
    fs::rename(&tmp_path, path)
        .with_context(|| format!("failed to replace {}", path.display()))?;
    Ok(())
}

pub(crate) fn truncate_err(msg: &str, max_chars: usize) -> String {
    msg.chars().take(max_chars).collect()
}
