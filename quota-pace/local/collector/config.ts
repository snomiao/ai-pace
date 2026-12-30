import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { assertPrivate, validBrowserHost } from "./private.ts";
export { privateDir } from "./private.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export const HOME = process.env.QUOTA_PACE_HOME || join(homedir(), ".local/state/ai-pace/usage");
export type Config = {
  sources: Record<string, number>;
  /** Explicitly awaiting an owner login, with no scheduled browser requests. */
  awaitingSignIn?: string[];
  profiles: Record<string, string>;
  browserHosts?: Record<string, string>;
  /** Retry a failed browser read on this host with the same registered email. */
  browserFallbackHost?: string;
  /** Optional second SSH login, made by the intermediary with its own key. */
  browserVia?: Record<string, string>;
  /** Verify the signed-in ChatGPT address or mailbox name inside the page. */
  chatgptLogins?: Record<string, string>;
  /** Expected Google account when a Chrome profile is selected by directory. */
  googleLogins?: Record<string, string>;
  /** One cswap list per poll. Slot numbers here belong to AI Pace. */
  cswap?: { host?: string; accounts: Record<string,string> };
  /** Optional host for independent Claude Code and Codex CLI readers. */
  cliHost?: string;
  /** Optional initial ChatGPT/Codex estimate. It expires without recording a reset. */
  expectedReset?: string;
  messages?: { file: string; count: { who: string; product: string; account: string }[] };
};

export function fallbackProfile(cfg:Config, source:string): string | undefined {
  const [site,slot] = source.split("-");
  const host = cfg.browserFallbackHost;
  if (!host || slot === "cli" || slot === "ssh" || !Object.hasOwn(cfg.sources,source) ||
      host.toLowerCase() === cfg.browserHosts?.[slot]?.toLowerCase()) return;
  // Folder names and the default profile are machine-specific. A ChatGPT
  // login can identify a profile only for that service, never for other sites.
  const email = /^[^\s@]+@[^\s@]+$/;
  const profile = cfg.profiles[slot];
  if (email.test(profile)) return profile;
  const login = cfg.chatgptLogins?.[slot];
  if (site === "chatgpt" && login && email.test(login)) return login;
}

export function readConfig(path = HOME): Config {
  const file = join(path,"config.json");
  assertPrivate(file);
  const cfg = JSON.parse(readFileSync(file,"utf8")) as Config;
  if ((cfg.cliHost!==undefined || Object.keys(cfg.sources).some(k=>k.endsWith("-ssh"))) &&
      !validBrowserHost(cfg.cliHost)) throw Error("Invalid CLI host");
  if (cfg.expectedReset !== undefined && (typeof cfg.expectedReset!=="string" ||
      !/(?:Z|[+-]\d\d:\d\d)$/.test(cfg.expectedReset) || !Number.isFinite(Date.parse(cfg.expectedReset))))
    throw Error("Expected reset must include a time zone");
  if (Object.hasOwn(cfg.sources,"cswap-cli")) {
    const {host,accounts} = cfg.cswap ?? {};
    if (host !== undefined && !validBrowserHost(host)) throw Error("Invalid cswap host");
    if (!accounts || !Object.keys(accounts).length || Array.isArray(accounts)) throw Error("Missing cswap accounts");
    const seen = new Set<string>();
    for (const [slot,email] of Object.entries(accounts)) {
      if (!/^\d{1,2}$/.test(slot) || !Object.hasOwn(cfg.sources,"claude-"+slot) ||
          typeof email !== "string" || !/^[^\s@]+@[^\s@]+$/.test(email) || seen.has(email.toLowerCase()))
        throw Error("Invalid cswap account");
      seen.add(email.toLowerCase());
    }
  }
  if (cfg.browserFallbackHost !== undefined && !validBrowserHost(cfg.browserFallbackHost))
    throw Error("Invalid browser fallback host");
  for (const [slot,host] of Object.entries(cfg.browserHosts??{})) {
    if (!/^\d{1,2}$/.test(slot) || !Object.hasOwn(cfg.profiles,slot) || !validBrowserHost(host))
      throw Error("Invalid browser host");
  }
  for (const [slot,via] of Object.entries(cfg.browserVia??{})) {
    if (!Object.hasOwn(cfg.browserHosts??{},slot) || !validBrowserHost(via) || via===cfg.browserHosts?.[slot])
      throw Error("Invalid browser intermediary");
  }
  for (const [slot,login] of Object.entries(cfg.chatgptLogins??{})) {
    if (!Object.hasOwn(cfg.sources,"chatgpt-"+slot) || typeof login!=="string" ||
        !/^[a-z0-9][a-z0-9._+-]{0,63}(?:@[a-z0-9][a-z0-9.-]{0,252})?$/i.test(login))
      throw Error("Invalid account check");
  }
  for (const key of cfg.awaitingSignIn ?? []) {
    if (key !== "ant-0" || !Object.hasOwn(cfg.profiles,"0") || Object.hasOwn(cfg.sources,key))
      throw Error("Invalid pending sign-in");
  }
  for (const [key,minutes] of Object.entries(cfg.sources)) {
    if (!/^(?:(?:claude|chatgpt|console|grok|gemini|google|kimi|deepseek)-\d{1,2}|(?:codex|claude)-(?:cli|ssh)|(?:cswap|agy)-cli)$/.test(key)
        || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw Error("Invalid source settings");
    const slot = key.split("-")[1];
    if (slot === "cli" || slot === "ssh") continue;
    const profile = cfg.profiles[slot];
    if (key.startsWith("google-") && !/^[^\s@]+@[^\s@]+$/.test(cfg.googleLogins?.[slot]??profile))
      throw Error("Missing Google account check");
    if (slot === "0" && profile === "") continue;
    if (key.startsWith("chatgpt-") && cfg.chatgptLogins?.[slot] && typeof profile==="string" &&
        /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(profile)) continue;
    if (typeof profile !== "string" || !/^(?:[^\s@]+@[^\s@]+|Profile \d+)$/.test(profile))
      throw Error("Missing registered browser profile");
  }
  return cfg;
}

export function atomic(path: string, data: string) {
  const tmp = path + "." + randomUUID();
  writeFileSync(tmp, data, { flag:"wx", mode:0o600 });
  renameSync(tmp,path);
}
