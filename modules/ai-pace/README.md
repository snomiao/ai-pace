# AI Pace for ay

Run this command on the machine serving the [private usage dashboard](../../quota-pace/local/README.md).

## Install from GitHub

Check `ay mod help` for `OWNER/REPO`. This syntax requires a runner with the [repository installer patch](windows/README.md) and a working Git and Rust toolchain. The standard 1.352.6 runner only accepts local library files on supported platforms. While the repository is private, Git must have read access.

Only install a trusted repository. Cargo build scripts and native modules run with your user permissions.

```sh
ay mod add snomiao/ai-pace
```

The installer checks the root `ay-module.json`, builds the locked crate in `modules/ai-pace` in a temporary directory and registers the resulting native library. Run `ay mod update snomiao/ai-pace` for subsequent versions.

## Read usage

```sh
ay ai-pace
ay ai-pace credits
ay ai-pace --json
ay ai-pace --help
```

`Used` is the percent spent. `Even` is the percent of time elapsed. An asterisk marks an earlier expected or announced reset. The five-hour columns use the account's own window and reset. A dash means no reading is available. The state describes the main budget. Check the five-hour limit before using a budget that is behind pace.

The command reads one report from `http://127.0.0.1:56045/pace.json`. The service calculates it from the same anonymized readings and saved reset settings as the UI. Overrides saved only in a browser apply in that browser. There are no browser launches or account logins in the module.

JSON exposes `budgets[]` with `account`, `label`, `used`, `even`, `delta`, `usable`, `read`, `reliable`, `forecast` and an optional `fiveHour` window. Times are Unix milliseconds. `reset` is the provider deadline and `due` is the effective deadline. Ignore stale or unreliable observations for scheduling.

`ay ai-pace credits --json` prints the credit balances alone. A zero balance is a reading. An unavailable reading displays a dash. The main table shows `off` when the provider explicitly disables the five-hour window.

## Build and register

Use a native module runner for your OS and architecture. Check `ay mod ls` first. The Windows build of agent-yes 1.352.6 requires the [Windows compatibility patch](windows/README.md).

From the repository root, run the following commands. The last command uses the Windows filename. Use `libai_pace.so` for dynamically linked Linux or `libai_pace.dylib` for macOS.

```sh
cargo test --release --locked --manifest-path modules/ai-pace/Cargo.toml
cargo build --release --locked --manifest-path modules/ai-pace/Cargo.toml
ay mod add ai-pace modules/ai-pace/target/release/ai_pace.dll
```

Registration copies a snapshot of the library. After rebuilding, use `ay mod update ai-pace FILE` to switch to it. Use `ay mod rollback ai-pace` to return to the previous snapshot, or `ay mod rm ai-pace` to unregister the command. The explicit invocation `ay mod run ai-pace --json` also works when a dynamic agent configuration disables shortcuts.
