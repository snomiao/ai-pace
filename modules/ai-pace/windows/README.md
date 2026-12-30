# Repository installation and Windows modules for agent-yes 1.352.6

The published Windows runner for this version displays `ay mod help` but rejects native commands. [The patch](agent-yes-1.352.6.patch) adds Windows support to the existing native module worker. It keeps the command catalog, name collision checks, snapshot updates and rollback. The worker checks ownership and the access list of the module store and opens DLLs with a restricted dependency search path. Only register libraries you trust. They execute with your user permissions.

The patch also implements `ay mod add OWNER/REPO` and `ay mod update OWNER/REPO` on compatible native runners. Repositories opt in with a root `ay-module.json` containing `{"schema":1,"name":"REPO"}`. The repository name must be an available lowercase command name. Put the Rust crate, including its lockfile, at `modules/REPO`. The crate must export `ay_mod_main_v1` from a `cdylib` named after the command with hyphens replaced by underscores. The installer builds the current default branch from GitHub using Git and Cargo.

## Rebuild the runner

Use PowerShell in the AI Pace repository, a local agent-yes repository containing the specified release, Git, Bun and Rust with the Windows MSVC toolchain. Set `$source` to the agent-yes repository. Use an empty build directory.

```powershell
$build = Join-Path $PWD 'target/ay-1.352.6-rebuild'
$patch = Join-Path $PWD 'modules/ai-pace/windows/agent-yes-1.352.6.patch'
git clone --no-checkout -c core.autocrlf=false "$source" "$build"
git -C "$build" checkout --detach 474c913755f32f76ea01e5dc77aeafaf71679299
git -C "$build" apply --check "$patch"
git -C "$build" apply "$patch"
cargo build --locked --manifest-path "$build/rs/Cargo.toml" --bin agent-yes --release
```

Stop if a command fails. The resulting runner is `rs/target/release/agent-yes.exe`. To test independently, copy it to a separate directory as `ay.exe`. Create the default private store once from the AI Pace repository root.

```powershell
bun -e 'import {privateDir} from \"./quota-pace/local/collector/private.ts\"; import {join} from \"node:path\"; privateDir(join(process.env.USERPROFILE,\".agent-yes\",\"native\"))'
```

The store is `%USERPROFILE%\.agent-yes\native\modules`. If `AGENT_YES_HOME` is set, the store is its `modules` child and that home must also have an owner-only access list. Run the test executable with `mod ls`, then follow the [module registration steps](../README.md#build-and-register).

## Installed runner and recovery

On the dashboard host the Bun launcher points to a per-user copy under `%USERPROFILE%\.bun\bin\.rustify\agent-yes\bin\1.352.6\commands-*`. The tested runner replaced only that directory's `ay.exe`. Its original is saved beside it as `ay.exe.stock-1.352.6`. The Bun launcher and package files remain unchanged.

To restore that original version, locate the directory with the backup and set `$commands` to its full path. Optionally unregister the module before restoring the stock runner. Restoring the stock runner disables Windows modules.

```powershell
$backup = Join-Path $commands 'ay.exe.stock-1.352.6'
$runner = Join-Path $commands 'ay.exe'
[IO.File]::Replace($backup, $runner, "$runner.with-modules")
ay --version
```

An agent-yes upgrade can switch the launcher to another version's runner. Check `ay mod ls` after upgrading. If it rejects native commands, use a compatible build for the new version. Keep the version of the runner and the Bun package in sync.
