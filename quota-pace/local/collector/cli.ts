import {clientEnv} from "./private.ts";
import {cswapCommand,cliCommand} from "./ssh.ts";
import {homedir} from "node:os";
import {join} from "node:path";
import {readStatus} from "./claude-status.mjs";
import {STALE_MINUTES, type Reading, type Dated} from "./pace.ts";
import type {Config} from "./config.ts";

// Only the fixed quota subcommands run here. Never forward the raw return
// value, diagnostics, account identities, or organization names to the feed.
async function jsonCommand(argv:string[]) {
  const p=Bun.spawn(argv,{env:clientEnv(),stdin:"ignore",stdout:"pipe",stderr:"pipe",timeout:45000});
  const [code,out,err]=await Promise.all([p.exited,new Response(p.stdout).text(),new Response(p.stderr).text()]);
  if (code!==0) throw Error(/please sign in|authentication required/i.test(err)?"Signed out":"Read failed");
  return JSON.parse(out);
}

// A model group is a quota key, not a Google identity. Only bind a unique
// configured email. Folder numbers and the browser's default are ambiguous.
export function agySlot(status:string, profiles:Config["profiles"]) {
  const email=/^Signed in as ([^\s@]+@[^\s@]+) \(Google OAuth\)\.?\s*$/im.exec(status)?.[1]?.toLowerCase();
  if (!email) return;
  const slots=Object.keys(profiles).filter(k=>/^\d{1,2}$/.test(k) && profiles[k]?.toLowerCase()===email);
  return slots.length===1 ? slots[0] : undefined;
}

async function agyLogin(profiles:Config["profiles"]) {
  const p=Bun.spawn(["agy","login","--status"],{env:clientEnv(),stdin:"ignore",stdout:"pipe",stderr:"pipe",timeout:15000});
  const [code,out,err]=await Promise.all([p.exited,new Response(p.stdout).text(),new Response(p.stderr).text()]);
  if (code!==0 && /not signed in/i.test(out+err)) throw Error("Signed out");
  return code===0 ? agySlot(out+"\n"+err,profiles) : undefined;
}

export function agyReadings(payload:any, now=Date.now(), slot?:string):Reading[] {
  const command=payload?.command;
  if (payload?.status!=="SUCCESS" || command?.name!=="usage" || !Array.isArray(command.data?.groups))
    throw Error("Invalid response");
  const rows:Reading[]=[];
  for (const group of command.data.groups) {
    for (const b of group?.buckets??[]) {
      // The third-party models share one Antigravity allowance. It is
      // unrelated to the user's Claude and ChatGPT subscriptions.
      const match=/^(gemini|3p)-(weekly|5h)$/.exec(b?.id);
      if (!match || b.disabled || b.window!==match[2]) continue;
      const remaining=b.remaining_fraction;
      if (!Number.isFinite(remaining) || remaining<0 || remaining>1) continue;
      const end=Date.parse(b.reset_time);
      if (b.reset_time && !(end>now)) continue;
      const week=b.window==="weekly";
      const prefix=slot && /^\d{1,2}$/.test(slot) ? slot+"-" : "";
      const id="agy-"+prefix+b.id;
      if (rows.some(r=>r.id===id)) throw Error("Invalid response");
      const disabled=week && group.buckets.some((other:any)=>other?.id===match[1]+"-5h" && other.disabled===true);
      rows.push({id,product:"Antigravity CLI",account:prefix+match[1],kind:week?"budget":"window",
        ...(disabled && {five_hour_disabled:true}),
        limit:week?"Weekly":"5h",window_hours:week?168:5,used_pct:100*(1-remaining),
        resets_at:b.reset_time?new Date(end).toISOString():null});
    }
  }
  if (!rows.length) throw Error("Invalid response");
  return rows;
}

export async function agy(profiles:Config["profiles"]) {
  const slot=await agyLogin(profiles);
  const data=await jsonCommand(["agy","usage","--json"]);
  if (slot!==await agyLogin(profiles)) throw Error("Account mismatch");
  return agyReadings(data,Date.now(),slot);
}

export type ClaudeSample = {read_at:string|null;readings:Reading[];error:string};
export type ClaudeBatch = Record<string,ClaudeSample>;

export type StatusReading = {at:number;windows:{hours:number;used:number;end:number}[]};

export async function claudeStatus(host?:string):Promise<StatusReading|null> {
  const value=host ? await jsonCommand(cliCommand("claude",host))
    : readStatus(join(homedir(),".local/state/ai-pace/native/claude-status.json"));
  if (value===null) return null;
  if (!Number.isFinite(value?.at) || !Array.isArray(value.windows) || value.windows.length>2 ||
      new Set(value.windows.map((w:any)=>w.hours)).size!==value.windows.length) throw Error("Invalid response");
  return {at:value.at,windows:value.windows.map(({hours,used,end}:StatusReading["windows"][number])=>{
    if (![5,168].includes(hours) || !Number.isFinite(used) || used<0 || used>100 || !Number.isFinite(end) ||
        end*1000<=value.at || end*1000>value.at+hours*3600000+60000) throw Error("Invalid response");
    return {hours,used,end};
  })};
}

// A statusLine payload has no account ID. Bind only to one confirmed
// subscription reset. Model caps and Duet credits can share the same time.
export function statusBatch(status:StatusReading|null,web:Reading[],now:number):ClaudeBatch {
  if (!status || status.at>now+60000 || now-status.at>STALE_MINUTES*60000) return {};
  const live=status.windows.filter(w=>w.end*1000>now);
  if (!live.length) return {};
  const primary=live.find(w=>w.hours===168)??live[0];
  const matches=web.filter(r=>r.product==="Claude" && !r.amount && r.window_hours===primary.hours &&
    r.id==="claude-"+r.account+(primary.hours===168?"-week":"-5h") &&
    Math.abs(Date.parse(r.resets_at??"")-primary.end*1000)<1000);
  if (matches.length!==1) throw Error("Account mismatch");
  const slot=matches[0].account;
  const readings=live.map(({hours,used,end}):Reading=>({
    id:"claude-"+slot+(hours===168?"-week":"-5h"),product:"Claude",account:slot,
    limit:hours===168?"Weekly":"5h",kind:hours===168?"budget":"window",window_hours:hours,
    used_pct:used,resets_at:new Date(end*1000).toISOString(),used_by:["Claude Code"],via:"Claude Code"
  }));
  return {[slot]:{read_at:new Date(status.at).toISOString(),readings,error:""}};
}

function claudeWindows(a:any,slot:string,now:number):ClaudeSample|null {
  // lastGoodUsage is display-only, even if the CLI was invoked just now.
  const at=Date.parse(a.usageFetchedAt);
  if (a.usageStatus!=="ok" || !a.usage || !Number.isFinite(at) || at>now+60000 ||
      now-at>STALE_MINUTES*60000 || a.usageAgeSeconds>STALE_MINUTES*60) return null;
  const readings:Reading[]=[];
  for (const [key,hours] of [["sevenDay",168],["fiveHour",5]] as const) {
    const w=a.usage[key];
    if (!Number.isFinite(w?.pct) || w.pct<0 || w.pct>100) continue;
    const end=Date.parse(w.resetsAt);
    if (!(end>now)) continue;
    const week=hours===168;
    readings.push({id:"claude-"+slot+(week?"-week":"-5h"),product:"Claude",account:slot,
      limit:week?"Weekly":"5h",kind:week?"budget":"window",window_hours:hours,
      used_pct:w.pct,resets_at:new Date(end).toISOString(),used_by:["Claude Code"],via:"cswap"});
  }
  return readings.length ? {read_at:new Date(at).toISOString(),readings,error:""} : null;
}

export function cswapReadings(payload:any, accounts:Record<string,string>,now=Date.now()):ClaudeBatch {
  if (payload?.schemaVersion!==1 || !Array.isArray(payload.accounts)) throw Error("Invalid response");
  const result:ClaudeBatch={};
  for (const [slot,email] of Object.entries(accounts)) {
    const matches=payload.accounts.filter((a:any)=>typeof a?.email==="string" && a.email.toLowerCase()===email.toLowerCase());
    const samples:ClaudeSample[]=matches.map((a:any)=>claudeWindows(a,slot,now)).filter(Boolean);
    samples.sort((a,b)=>b.read_at!.localeCompare(a.read_at!));
    // Personal and organization entries can be aliases. Accept duplicates
    // only when their windows agree, never pick the first account in a list.
    const first=samples[0];
    if (first && samples.every(s=>JSON.stringify(s.readings)===JSON.stringify(first.readings))) {
      result[slot]=first;
      continue;
    }
    const states=matches.map((a:any)=>a.usageStatus);
    const error=!matches.length || first ? "Account mismatch" :
      states.includes("keychain_unavailable") ? "Keychain unavailable" :
      states.some((s:string)=>["token_expired","relogin_required","no_credentials"].includes(s)) ? "Signed out" :
      states.includes("ok") ? "No fresh quota" : "Read failed";
    result[slot]={read_at:null,readings:[],error};
  }
  return result;
}

export async function cswap(config:Config) {
  if (!config.cswap || !config.sources["cswap-cli"]) throw Error("Missing cswap accounts");
  return cswapReadings(await jsonCommand(cswapCommand(config.cswap.host)),config.cswap.accounts);
}

// Keep one subscription row. Only its usage and observation time can come
// from a CLI. Web-only cards, grants and model caps retain their own clocks.
export function mergeClaude(web:Dated[],sample:ClaudeSample,now:number) {
  if (sample.error || !sample.read_at || now-Date.parse(sample.read_at)>STALE_MINUTES*60000) return;
  for (const cli of sample.readings) {
    if (!cli.resets_at || Date.parse(cli.resets_at)<=now) continue;
    const current=web.find(d=>d.reading.id===cli.id);
    if (!current) {
      web.push({reading:cli,read_at:sample.read_at});
      continue;
    }
    const r=current.reading;
    if (r.account!==cli.account || r.product!=="Claude" || r.amount || r.kind!==cli.kind ||
        r.window_hours!==cli.window_hours) continue;
    const end=Date.parse(r.resets_at??"");
    if (end>now && Math.abs(end-Date.parse(cli.resets_at))>60000) continue;
    const newer=sample.read_at>current.read_at;
    current.reading={...r,used_by:[...new Set([...(r.used_by??[]),"Claude Code"])],
      ...(newer && {used_pct:cli.used_pct,resets_at:cli.resets_at,via:cli.via})};
    if (newer) current.read_at=sample.read_at;
  }
}
