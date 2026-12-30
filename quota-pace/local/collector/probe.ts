import { browser } from "./browser.ts";
import { browserSSH } from "./ssh.ts";
import { readConfig, HOME, atomic, fallbackProfile } from "./config.ts";
import { codex, WEB } from "./read.ts";
import { agy, cswap, claudeStatus, type StatusReading, type ClaudeBatch } from "./cli.ts";
import type { Reading } from "./pace.ts";

function valid(r: Reading) {
  return /^[a-z0-9_-]+$/.test(r.id) && (r.used_pct === null || Number.isFinite(r.used_pct))
    && (!r.resets_at || Number.isFinite(Date.parse(r.resets_at)))
    && (!r.window_hours || r.window_hours > 0)
    && (r.cards ?? []).every(c => !c.expires_at || Number.isFinite(Date.parse(c.expires_at)));
}

export async function once(source: string, fallback = false): Promise<Reading[]> {
  const config = readConfig();
  if (!Object.hasOwn(config.sources,source)) throw Error("Unknown source");
  if ((source === "codex-cli" || source === "codex-ssh") && !fallback)
    return codex(source==="codex-ssh"?config.cliHost:undefined,config.chatgptLogins);
  if (source === "agy-cli" && !fallback) return agy(config.profiles);
  const [name,slot] = source.split("-");
  const ask = WEB[name as keyof typeof WEB];
  const profile = fallback ? fallbackProfile(config,source) : config.profiles[slot];
  if (profile === undefined) throw Error("Profile unavailable");
  const host = fallback ? config.browserFallbackHost : config.browserHosts?.[slot];
  const tab = browser(name,profile,host ? browserSSH(host,fallback ? undefined : config.browserVia?.[slot]) : undefined);
  const result = await (name==="chatgpt" ? WEB.chatgpt(tab,slot,config.chatgptLogins?.[slot])
    : name==="google" ? WEB.google(tab,slot,config.googleLogins?.[slot]??config.profiles[slot]) : ask(tab,slot));
  if (!result.length || !result.every(valid)) throw Error("Invalid response");
  return result;
}

// Only these fixed diagnostics can leave a failed probe. Browser and
// provider error text can include a URL, an address or a credential.
export function problem(e: unknown) {
  const reason = e instanceof Error ? e.message : "";
  if (reason === "Profile unavailable" || reason === "Account mismatch") return reason;
  if (/Signed out|沒有登入|登入過期|status 401/.test(reason)) return "Signed out";
  if (/^Browser (eval|open|run-code) (format|unavailable)$/.test(reason)) return reason;
  if (["Local browser required","Cannot open usage page","Invalid response","Billing unavailable","Invalid grant"].includes(reason)) return reason;
  if (e instanceof SyntaxError) return "Invalid data";
  return "Read failed";
}

if (import.meta.main) {
  const source = Bun.argv[2];
  const started = Date.now();
  function report(result: {ok:boolean; readings?:Reading[]; accounts?:ClaudeBatch; status?:StatusReading|null; error?:string}) {
    if (process.env.QUOTA_PACE_POLL === "1" && /^(?:[a-z]+-\d{1,2}|(?:codex|claude)-(?:cli|ssh)|(?:cswap|agy)-cli)$/.test(source)) {
      try {
        atomic(HOME+"/health-"+source+".json",JSON.stringify({duration_ms:Date.now()-started,error:result.error??""}));
      } catch { /* the collector still receives this result */ }
    }
    console.log(JSON.stringify(result));
  }
  try {
    if (process.env.QUOTA_PACE_POLL !== "1") throw Error("Polling disabled");
    if (["claude-cli","claude-ssh"].includes(source) && Bun.argv[3]!=="--fallback") {
      const config=readConfig();
      if (!config.sources[source]) throw Error("Unknown source");
      report({ok:true,status:await claudeStatus(source==="claude-ssh"?config.cliHost:undefined)});
    } else if (source==="cswap-cli" && Bun.argv[3]!=="--fallback") {
      report({ok:true,accounts:await cswap(readConfig())});
    } else {
      const readings = await once(source,Bun.argv[3] === "--fallback");
      report({ok:true,readings});
    }
  } catch (e) {
    report({ok:false,error:problem(e)});
  }
}
