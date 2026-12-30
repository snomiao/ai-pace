# Private usage dashboard

Run one Bun service on the machine that has the signed-in CLI or browser. The [AI Pace command](../../modules/ai-pace/README.md) reads its loopback report. Installing the command does not start the service.

## Quick start with Antigravity

Run `agy login --status` and `agy usage --json` to check that the CLI is ready. From this repository's root, use Bun to create an owner-only settings directory and start the collector. This example uses the default state path and leaves an existing configuration untouched.

```js
// Save this as setup.mjs at the repository root and run bun setup.mjs once.
import { HOME, privateDir } from "./quota-pace/local/collector/config.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
privateDir(HOME);
writeFileSync(join(HOME, "config.json"), JSON.stringify({
  sources: { "agy-cli": 10 }, profiles: {}
}), { flag: "wx", mode: 0o600 });
```

```sh
bun --hot quota-pace/local/server.js --collect
```

Open [the dashboard](http://127.0.0.1:56045/). Allow the first poll to finish. From a second terminal, run `ay ai-pace`. The dashboard and the command read the same snapshots. Refreshing either does not spend a model request.

## Account settings

Keep `config.json` outside this repository. The default directory is `~/.local/state/ai-pace/usage`. Set `QUOTA_PACE_HOME` to choose another owner-only directory. Source intervals are in minutes. The reader considers a reading stale after 30 minutes.

* `agy-cli` reads the current Antigravity CLI sign-in. The Gemini and Claude + GPT model groups have independent windows. A unique matching email in `profiles` identifies the numeric slot. The command works without an email mapping.
* `gemini-0` reads the Gemini web limits using Rechrome. Its weekly and five-hour usage can differ from Antigravity on the same Google account.
* `google-0` reads the [Google One AI credit balance](https://one.google.com/ai/activity) for free and paid accounts. It requires a matching Google account. Configure an email selector in `profiles["0"]` or set `googleLogins["0"]` for a profile selected by folder. The credits view reports balances separately from percentage limits.

For browser readers, install Rechrome, register the profile, and use a loopback `RECHROME_URL`. Each additional account uses its own slot number. Email labels are resolved separately on the owner-only dashboard. The CLI reports anonymous account slots.
