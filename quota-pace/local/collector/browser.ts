import { HOME } from "./config.ts";
import { homedir } from "node:os";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { join } from "node:path";
import { clientEnv } from "./private.ts";
import type { Tab } from "./read.ts";

const silent = () => {
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () { this.muted=true; this.volume=0; return play.call(this); };
  for (const event of ["play","playing","volumechange"]) document.addEventListener(event, e=>{
    if (e.target instanceof HTMLMediaElement && !e.target.muted) e.target.muted=true;
  },true);
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function(dest, ...args) {
    if (dest instanceof AudioDestinationNode) {
      const zero = this.context.createGain();
      zero.gain.value=0;
      connect.call(zero,dest);
      connect.call(this,zero,...args);
      return dest;
    }
    return connect.call(this,dest,...args);
  };
  if (typeof MediaDevices !== "undefined") MediaDevices.prototype.getUserMedia = () => Promise.reject(new DOMException("Disabled","NotAllowedError"));
  Object.assign(window,{__paceQuiet:true});
};

export const hosts: Record<string,string> = {
  claude:"claude.ai", chatgpt:"chatgpt.com", gemini:"gemini.google.com", console:"platform.claude.com",
  kimi:"www.kimi.com", deepseek:"platform.deepseek.com", grok:"grok.com", google:"one.google.com"
};

const resting = (site: string) => "https://" + hosts[site] +
  (site==="google" ? "/ai/activity?hl=en" : site === "deepseek" ? "/favicon.svg" : "/robots.txt");
const readerPages = [...Object.keys(hosts).map(resting), "https://www.kimi.com/settings/subscription"];

// Depending on the CLI version, "not open" arrives on either stream. Never
// forward diagnostic text (it may include a private profile selector).
export function browserResult(code: number, stdout: string, stderr: string) {
  const text = stdout.trim();
  if (code === 0 && !/^### Error|^Error:/m.test(text)) return {ok:true, text, missing:false};
  if (/profile.*does not match|does not match.*profile|no registered profile/i.test(text+"\n"+stderr))
    throw Error("Profile unavailable");
  const absent = /^(?:the )?browser '[^'\r\n]*' is not open\b/im;
  return {ok:false, text:"", missing:absent.test(text) || absent.test(stderr)};
}

// A registration can survive deletion of its Chrome folder. Rechrome also
// accepts fuzzy selectors, which are unsafe for an unattended usage reader.
// Require one matching Chrome row and a registration on that same folder.
type ChromeFolders = Record<string,{user_name?:string}>;
export function registeredLocalProfile(list: string, email: string, folders: ChromeFolders) {
  const lines = list.replace(/\x1b\[[0-9;]*m/g,"").split(/\r?\n/);
  const header = lines.find(line=>/^TYPE\s+EMAIL \/ SELECTOR/.test(line));
  if (!header) return false;
  const start = header.indexOf("EMAIL / SELECTOR"), end = header.indexOf("PROFILE NAME");
  const folder = header.indexOf("FOLDER"), status = header.indexOf("CONNECTION");
  if (end<=start || folder<=end || status<=folder) return false;
  const matches = lines.filter(line=>/^Chrome\s/.test(line) &&
    line.slice(start,end).trim().toLowerCase()===email.toLowerCase() &&
    /^(Connected|Registered \/ (idle|unknown))(?:\s|$)/.test(line.slice(status)));
  if (matches.length!==1) return false;
  const dir=matches[0].slice(folder,status).trim();
  return folders[dir]?.user_name?.toLowerCase()===email.toLowerCase();
}

function windowsProfiles(): ChromeFolders {
  try {
    const file=join(process.env.LOCALAPPDATA!, "Google","Chrome","User Data","Local State");
    return JSON.parse(readFileSync(file,"utf8")).profile?.info_cache ?? {};
  } catch { return {}; }
}

async function rech(profile: string, args: string[]) {
  const RECHROME_URL = process.env.RECHROME_URL ??
    parseEnv(readFileSync(join(homedir(),".env.local"),"utf8")).RECHROME_URL;
  if (!RECHROME_URL || !["localhost","127.0.0.1","[::1]"].includes(new URL(RECHROME_URL).hostname))
    throw Error("Local browser required");
  const env = {...clientEnv(), RECHROME_URL, RECHROME_PROFILE:profile, RECH_ON:"here"};
  if (process.platform==="win32" && profile.includes("@") && args[2]==="run-code") {
    const list=Bun.spawnSync(["rech","profile"],{cwd:HOME,env,stdin:"ignore",stderr:"ignore",stdout:"pipe",timeout:15000});
    if (!list.success || !registeredLocalProfile(list.stdout.toString(),profile,windowsProfiles())) throw Error("Profile unavailable");
  }
  const p=Bun.spawn(["rech", ...(profile?["--profile",profile]:[]), ...args],{cwd:HOME,env,stdin:"ignore",stderr:"pipe",stdout:"pipe",timeout:75000});
  const [code,out,err] = await Promise.all([p.exited,new Response(p.stdout).text(),new Response(p.stderr).text()]);
  return browserResult(code,out,err);
}

// The scheduler visits one source at a time. Keep a single named session (one
// Chrome tab group) across probe processes and providers in each profile.
// rech namespaces the session by the selected profile and working directory.
export function browser(site: string, profile: string, run = rech): Tab {
  if (!Object.hasOwn(hosts,site)) throw Error("Unknown source");
  const rest = resting(site);
  const missing = Symbol("session not open");
  async function command(...args: string[]) {
    const group=site==="google" ? "--isolate=ai-pace-credits" : "--isolate=ai-pace";
    const {ok,text,missing:absent} = await run(profile,[group,"--raw",...args]);
    if (!ok) {
      if (args[0] === "run-code" && absent) return missing;
      throw Error("Browser "+args[0]+" unavailable");
    }
    if (args[0] === "open") return true;
    try { return JSON.parse(text); }
    catch { throw Error("Browser "+args[0]+" format"); }
  }
  const origin = JSON.stringify("https://" + hosts[site]);
  async function evaluate(fn: string) {
    // Recheck the origin in the same evaluation as the read, even if a
    // login redirect happened between navigation and execution.
    return command("eval",'async () => { if(location.origin !== '+origin+' || window.__paceQuiet !== true) throw Error("Unexpected page"); return ('+fn+')(); }');
  }
  async function open() {
    // Do not take over a user page or navigate an ambiguous selection. The
    // init script belongs to the page and persists across origin changes.
    const visit = `async page => {
      if (page.context().pages().length !== 1) return false;
      const rest = ${JSON.stringify(rest)};
      // Google One removes the language query after rendering. Only allow
      // this page inside its dedicated, already muted reader session.
      const creditPage = () => ${site==="google"} && new URL(page.url()).origin==="https://one.google.com"
        && new URL(page.url()).pathname==="/ai/activity";
      const ready = () => page.url() === rest || creditPage();
      const quiet = await page.evaluate(() => window.__paceQuiet === true);
      if (page.url() !== "about:blank" && (!quiet || !(creditPage() || ${JSON.stringify(readerPages)}.includes(page.url())))) return false;
      if (quiet && page.url() === rest && ${site!=="google"}) return true;
      page.setDefaultTimeout(18000);
      if (!quiet) await page.addInitScript({content:${JSON.stringify("("+silent.toString()+")()")}});
      const response = await page.goto(rest, {waitUntil:"domcontentloaded"});
      // An unexpected redirect from this check must not strand the whole profile.
      if (!ready() && response && response.url() === page.url()) {
        await page.goto("about:blank");
        return false;
      }
      return ready() && await page.evaluate(() => window.__paceQuiet === true);
    }`;
    let ready = await command("run-code",visit);
    if (ready === missing) {
      await command("open","about:blank","--bg");
      ready = await command("run-code",visit);
    }
    if (ready !== true) throw Error("Cannot open usage page");
  }
  async function job(body:string) {
    const wrapped='async () => { try { return await (async()=>{'+body+'})(); } '+
      'catch (err) { return {error:/^status \\d{3}$/.test(err.message) ? err.message : "Request failed"}; } }';
    return evaluate(wrapped);
  }
  return {open, evaluate, job};
}
