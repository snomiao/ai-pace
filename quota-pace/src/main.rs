use anyhow::Result;
use chrono::Utc;
use clap::{Parser, Subcommand, ValueEnum};
use quota_pace::alert::{evaluate_alerts, AlertState};
use quota_pace::config::{expand_tilde, PaceConfig};
use quota_pace::http::UreqHttpClient;
use quota_pace::pace::evaluate_report;
use quota_pace::providers::collect_all;
use quota_pace::render::{render_alerts, render_summary};
use serde::Serialize;
use std::path::PathBuf;
use std::process::ExitCode;

#[derive(Debug, Parser)]
#[command(
    name = "quota-pace",
    version,
    about = "Even-pace quota detector and alert engine for AI subscriptions and prepaid API credits"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Poll all configured sources, evaluate even-pace alerts with hysteresis, and update state.
    Check {
        /// Path to a JSON or TOML configuration file.
        #[arg(short, long, env = "QUOTA_PACE_CONFIG")]
        config: PathBuf,
        /// Override the alert state JSON file path.
        #[arg(long, env = "QUOTA_PACE_STATE")]
        state: Option<PathBuf>,
        /// Evaluate without writing changes to the alert state file.
        #[arg(long)]
        dry_run: bool,
        /// Emit structured JSON output instead of human-readable text.
        #[arg(long)]
        json: bool,
        /// Exit with status 2 when any alert is newly fired or repeated.
        #[arg(long)]
        exit_code: bool,
    },
    /// Poll all configured sources and render a per-pool fleet summary with earliest reset.
    Summary {
        /// Path to a JSON or TOML configuration file.
        #[arg(short, long, env = "QUOTA_PACE_CONFIG")]
        config: PathBuf,
        /// Emit structured JSON output instead of human-readable text.
        #[arg(long)]
        json: bool,
    },
    /// Print a starter configuration template to stdout.
    Init {
        #[arg(long, value_enum, default_value_t = ConfigFormat::Json)]
        format: ConfigFormat,
    },
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum ConfigFormat {
    Json,
    Toml,
}

#[derive(Debug, Serialize)]
struct CheckOutput {
    report: quota_pace::model::PaceReport,
    alerts: quota_pace::alert::AlertEvaluation,
    state_persisted: bool,
}

fn main() -> ExitCode {
    match run() {
        Ok(code) => code,
        Err(err) => {
            eprintln!("quota-pace error: {err:#}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<ExitCode> {
    let cli = Cli::parse();
    match cli.command {
        Commands::Init { format } => {
            let example = PaceConfig::starter_example();
            match format {
                ConfigFormat::Json => println!("{}", serde_json::to_string_pretty(&example)?),
                ConfigFormat::Toml => println!("{}", toml::to_string_pretty(&example)?),
            }
            Ok(ExitCode::SUCCESS)
        }
        Commands::Summary { config, json } => {
            let cfg = PaceConfig::from_path(&expand_tilde(&config))?;
            let now = Utc::now();
            let http = UreqHttpClient;
            let collected = collect_all(&cfg, &http, now);
            let report = evaluate_report(&collected, &cfg, now);
            if json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                println!("{}", render_summary(&report, cfg.timezone_offset_minutes));
            }
            Ok(ExitCode::SUCCESS)
        }
        Commands::Check {
            config,
            state,
            dry_run,
            json,
            exit_code,
        } => {
            let cfg = PaceConfig::from_path(&expand_tilde(&config))?;
            let state_path = state
                .or_else(|| cfg.state_path.clone())
                .map(|p| expand_tilde(&p));
            let mut alert_state = match &state_path {
                Some(path) => AlertState::load(path)?,
                None => AlertState::default(),
            };

            let now = Utc::now();
            let http = UreqHttpClient;
            let collected = collect_all(&cfg, &http, now);
            let report = evaluate_report(&collected, &cfg, now);
            let alerts = evaluate_alerts(&report, &cfg, &mut alert_state, now);

            let mut state_persisted = false;
            if !dry_run {
                if let Some(path) = &state_path {
                    alert_state.save_atomic(path)?;
                    state_persisted = true;
                }
            }

            let triggered = !alerts.notify.is_empty();
            if json {
                let payload = CheckOutput {
                    report,
                    alerts,
                    state_persisted,
                };
                println!("{}", serde_json::to_string_pretty(&payload)?);
            } else {
                println!("{}", render_summary(&report, cfg.timezone_offset_minutes));
                println!();
                println!("{}", render_alerts(&alerts, cfg.timezone_offset_minutes));
            }

            if exit_code && triggered {
                Ok(ExitCode::from(2))
            } else {
                Ok(ExitCode::SUCCESS)
            }
        }
    }
}
