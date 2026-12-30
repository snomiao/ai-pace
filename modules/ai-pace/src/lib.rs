//! A read-only ay command for the local AI Pace dashboard.
use serde::Deserialize;
use std::{
    ffi::{c_char, c_int, CStr},
    io::{self, Read, Write},
    panic::catch_unwind,
    time::Duration,
};

const URL: &str = "http://127.0.0.1:56045/pace.json";
const HELP: &str = "ay ai-pace [usage|credits] [--json]
Show AI Pace budgets, even pace, five-hour limits and time to reset.
  credits      Show account balances, including zero balances
  --json       Print the report with percentages and Unix milliseconds
  -h, --help   Show this help
  --version    Print the module version
Reads the local dashboard at http://127.0.0.1:56045/ without starting a collector.";
const MAX_BODY: u64 = 1024 * 1024;

#[derive(Deserialize)]
struct Report {
    now: i64,
    offline: bool,
    partial: bool,
    budgets: Vec<Budget>,
    #[serde(default)]
    credits: Vec<Credit>,
}

#[derive(Deserialize)]
struct Credit {
    account: String,
    label: String,
    balance: Option<String>,
    reliable: bool,
}

#[derive(Deserialize)]
struct Budget {
    account: String,
    label: String,
    #[serde(flatten)]
    window: Window,
    #[serde(rename = "fiveHour")]
    five_hour: Option<Window>,
    #[serde(default, rename = "fiveHourDisabled")]
    five_hour_disabled: bool,
}

#[derive(Deserialize)]
struct Window {
    used: Option<f64>,
    even: Option<f64>,
    due: Option<i64>,
    deadline: String,
    state: String,
    reliable: bool,
}

fn fetch() -> Result<Vec<u8>, &'static str> {
    let response = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(5))
        .build()
        .get(URL)
        .set("X-Usage", "local")
        .call()
        .map_err(|_| "cannot read AI Pace. Check the local dashboard at http://127.0.0.1:56045/")?;
    if response.status() != 200 {
        return Err("unexpected response from the local dashboard");
    }
    let mut bytes = vec![];
    response
        .into_reader()
        .take(MAX_BODY + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "incomplete AI Pace response")?;
    if bytes.len() as u64 > MAX_BODY {
        return Err("AI Pace response too large");
    }
    Ok(bytes)
}

fn percent(value: Option<f64>) -> String {
    value.map_or_else(|| "-".into(), |v| format!("{v:.1}%"))
}

fn remaining(due: Option<i64>, now: i64) -> String {
    let Some(end) = due else { return "-".into() };
    let minutes = end.saturating_sub(now).max(0).saturating_add(59999) / 60000;
    let hours = minutes / 60;
    if hours >= 24 {
        format!("{}d{:02}h", hours / 24, hours % 24)
    } else {
        format!("{hours}h{:02}m", minutes % 60)
    }
}

fn display_text(text: &str) -> String {
    text.chars().filter(|c| !c.is_control()).take(48).collect()
}

fn table(report: Report, out: &mut impl Write) -> io::Result<()> {
    if report.offline || report.partial {
        writeln!(
            out,
            "Warning: {}",
            if report.offline {
                "dashboard offline"
            } else {
                "partial readings"
            }
        )?;
    }
    if report.budgets.is_empty() {
        return writeln!(out, "No budget readings in AI Pace.");
    }
    let names: Vec<_> = report
        .budgets
        .iter()
        .map(|b| {
            let name = display_text(&b.account)
                .replace(" · ", " ")
                .replacen("Antigravity CLI ", "agy ", 1)
                .replacen("Gemini ", "Gemini web ", 1);
            match b.label.as_str() {
                "Weekly budget" => name,
                "Monthly budget" => format!("{name} monthly"),
                label => format!("{name} {}", display_text(label)),
            }
        })
        .collect();
    let width = names
        .iter()
        .map(|s| s.chars().count())
        .max()
        .unwrap()
        .max(7);
    writeln!(
        out,
        "{:<width$} {:>6} {:>6} {:>7} {:>6} {:>7} {:>6}  State",
        "Account", "Used", "Even", "Due in", "5h", "5h even", "5h due"
    )?;
    let mut planned = false;
    for (b, name) in report.budgets.iter().zip(names) {
        let w = &b.window;
        let mut due = remaining(w.due, report.now);
        if w.deadline != "provider" {
            due.push('*');
            planned = true;
        }
        let (used, even, reset) = match &b.five_hour {
            Some(s) if s.reliable => (
                percent(s.used),
                percent(s.even),
                remaining(s.due, report.now),
            ),
            Some(s) => (display_text(&s.state), "-".into(), "-".into()),
            None if b.five_hour_disabled => ("off".into(), "-".into(), "-".into()),
            None => ("-".into(), "-".into(), "-".into()),
        };
        writeln!(
            out,
            "{name:<width$} {:>6} {:>6} {due:>7} {used:>6} {even:>7} {reset:>6}  {}",
            percent(w.used),
            percent(w.even),
            display_text(&w.state)
        )?;
    }
    if planned {
        writeln!(out, "* Pace uses an earlier expected or announced reset.")?;
    }
    Ok(())
}

fn credit_table(report: Report, out: &mut impl Write) -> io::Result<()> {
    if report.credits.is_empty() {
        return writeln!(out, "No credit balances reported.");
    }
    writeln!(out, "{:<26} {:<22} {:>18}", "Account", "Type", "Balance")?;
    for item in report.credits {
        writeln!(
            out,
            "{:<26} {:<22} {:>18}{}",
            display_text(&item.account).replace(" · ", " "),
            display_text(&item.label),
            display_text(item.balance.as_deref().unwrap_or("-")),
            if item.reliable { "" } else { "  check reading" }
        )?;
    }
    Ok(())
}

fn run(
    args: &[&str],
    out: &mut impl Write,
    read: impl FnOnce() -> Result<Vec<u8>, &'static str>,
) -> Result<(), &'static str> {
    let write_error = "cannot write command output";
    let credits = args.first() == Some(&"credits");
    let args = if credits {
        &args[1..]
    } else {
        args.strip_prefix(&["usage"]).unwrap_or(args)
    };
    let json = match args {
        ["-h" | "--help" | "help"] => return writeln!(out, "{HELP}").map_err(|_| write_error),
        ["--version"] => {
            return writeln!(out, "ai-pace {}", env!("CARGO_PKG_VERSION")).map_err(|_| write_error)
        }
        [] => false,
        ["--json"] => true,
        _ => return Err("usage: ay ai-pace [usage|credits] [--json]"),
    };
    let bytes = read()?;
    let report: Report = serde_json::from_slice(&bytes).map_err(|_| "invalid AI Pace report")?;
    if json && credits {
        let value: serde_json::Value =
            serde_json::from_slice(&bytes).map_err(|_| "invalid AI Pace report")?;
        writeln!(
            out,
            "{}",
            value.get("credits").unwrap_or(&serde_json::json!([]))
        )
    } else if json {
        out.write_all(&bytes).and_then(|_| writeln!(out))
    } else if credits {
        credit_table(report, out)
    } else {
        table(report, out)
    }
    .map_err(|_| write_error)
}

/// # Safety
/// ay supplies argc pointers to NUL-terminated strings valid for this call.
/// The first string is the registered command name.
#[no_mangle]
pub unsafe extern "C" fn ay_mod_main_v1(argc: c_int, argv: *const *const c_char) -> c_int {
    if argv.is_null() || !(1..=64).contains(&argc) {
        return 2;
    }
    catch_unwind(|| {
        let mut args = Vec::new();
        for &ptr in &unsafe { std::slice::from_raw_parts(argv, argc as usize) }[1..] {
            if ptr.is_null() {
                return 2;
            }
            let Ok(arg) = unsafe { CStr::from_ptr(ptr) }.to_str() else {
                return 2;
            };
            args.push(arg);
        }
        let mut out = io::stdout().lock();
        match run(&args, &mut out, fetch) {
            Ok(()) => {
                if out.flush().is_ok() {
                    0
                } else {
                    1
                }
            }
            Err(reason) => {
                let _ = writeln!(io::stderr(), "ai-pace: {reason}");
                1
            }
        }
    })
    .unwrap_or(1)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Result<Vec<u8>, &'static str> {
        Ok(serde_json::to_vec(&serde_json::json!({
            "now":0, "partial":false, "offline":false,
            "budgets":[{"account":"Example · 1", "label":"Weekly budget", "used":21.5, "even":30,
                "reliable":true, "state":"behind", "due":90000000, "deadline":"expected",
                "fiveHour":{"used":72, "even":54, "reliable":true, "state":"ahead",
                            "deadline":"provider", "due":3600000}}]
        }))
        .unwrap())
    }
    #[test]
    fn credits_include_zero_and_exclude_unrelated_budgets() {
        let sample = || {
            Ok(br#"{"now":0,"offline":false,"partial":false,"budgets":[],
            "credits":[{"account":"Google One","label":"AI credits","balance":"0 credits","reliable":true}]}"#.to_vec())
        };
        let mut out = vec![];
        run(&["credits"], &mut out, sample).unwrap();
        assert!(String::from_utf8(out).unwrap().contains("0 credits"));
        let mut out = vec![];
        run(&["credits", "--json"], &mut out, sample).unwrap();
        let rows: serde_json::Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(rows[0]["balance"], "0 credits");
    }
    #[test]
    fn offline_flags_never_request_data() {
        let mut out = vec![];
        for flag in ["-h", "--help", "--version"] {
            run(&[flag], &mut out, || panic!()).unwrap();
        }
        assert!(run(&["--unexpected"], &mut out, || panic!()).is_err());
    }
    #[test]
    fn format_both_windows_and_earlier_deadline() {
        let mut out = vec![];
        run(&[], &mut out, sample).unwrap();
        let text = String::from_utf8(out).unwrap();
        for field in [
            "Example 1",
            "21.5%",
            "30.0%",
            "1d01h*",
            "72.0%",
            "54.0%",
            "1h00m",
            "behind",
        ] {
            assert!(text.contains(field), "{text}");
        }
    }
    #[test]
    fn json_keeps_the_report_and_rejects_invalid_responses() {
        let mut out = vec![];
        run(&["usage", "--json"], &mut out, sample).unwrap();
        assert_eq!(out, [sample().unwrap(), vec![b'\n']].concat());
        assert!(run(&["--json"], &mut out, || Ok(b"{}".to_vec())).is_err());
        assert!(run(&[], &mut out, || Err("offline")).is_err());
    }
}
