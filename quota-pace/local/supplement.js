import { readFileSync } from "node:fs";
import { assertPrivate, clientEnv } from "./collector/private.ts";
import { homedir } from "node:os";
import { HOUR, MAX_AGE } from "./pace.js";

// Separate from the raw feed and public outputs. Only the owner-specific
// endpoint receives display addresses. The browser profile never leaves here.
export function identitySettings(file) {
  if (!file) return {};
  assertPrivate(file);
  try { return JSON.parse(readFileSync(file,"utf8")); }
  catch { throw Error("Check private account settings"); }
}
export function labels(settings) {
  const result = {};
  for (const [slot, s] of Object.entries(settings)) {
    if (/^\d{1,2}$/.test(slot) && typeof s?.email === "string" && /^[^@\s]+@[^@\s]+$/.test(s.email))
      result[slot] = {email:s.email, profile:s.source === "profile"};
  }
  return result;
}
async function readProfile(profile) {
  const run = Bun.spawn([process.execPath,"--env-file="+homedir()+"/.env.local",import.meta.dir+"/gemini-probe.js"],
    {env:{ ...clientEnv(),QUOTA_PACE_HOME:process.env.QUOTA_PACE_HOME,USAGE_BROWSER_PROFILE:profile },stdin:"ignore",stdout:"pipe",stderr:"ignore",timeout:95000});
  const data = await new Response(run.stdout).json();
  if (await run.exited !== 0) throw Error();
  return data;
}

function limited(week, short) {
  if (!week?.left || !short?.left || week.used >= 1 || short.used >= 1) return null;
  const weekly = week.left/(1-week.used);
  const perWindow = short.left/(1-short.used);
  const more = Math.max(0,Math.ceil((week.reset-short.reset-1000)/(5*HOUR)));
  return Math.min(100*(1-week.used),100*(short.left + more*perWindow)/weekly);
}

function recent(history, key) {
  const last = history.at(-1);
  if (!last?.[key]) return null;
  const samples = history.filter(item => item[key] && last.at-item.at <= 2*HOUR &&
    Math.abs(last[key].reset-item[key].reset) < HOUR/6);
  const restart = samples.findLastIndex((s,i)=>i && s[key].used < samples[i-1][key].used-.01);
  const first = samples[Math.max(0,restart)];
  if (!first || last.at-first.at < HOUR/3) return null;
  return Math.max(0,100*(last[key].used-first[key].used)*HOUR/(last.at-first.at));
}

// The shared reader stays authoritative. A requested extra slot is read
// only when absent from the feed, with a single reusable background tab.
export function extraGemini(account, profile, probe = readProfile, clock = Date.now) {
  const history = [], finished = [];
  const name = "gemini-"+account;
  let next=0, tried=null, error="", active=null;
  async function sample() {
    try {
      const result=await probe(profile);
      if (result?.signedOut) { error="Signed out"; return; }
      if (!result?.week && !result?.short) throw Error();
      const at=clock(), prior=history.at(-1);
      if (prior?.week?.reset <= at && result.week && result.week.reset > prior.week.reset) {
        finished.unshift({product:"Gemini",account,limit:"Weekly",resets_at:new Date(prior.week.reset).toISOString(),
          read_at:new Date(prior.at).toISOString(),left_pct:100*(1-prior.week.used)});
        finished.splice(4);
      }
      history.push({at,week:result.week,short:result.short});
      if(history.length>15)history.shift();
      error="";
    } catch { error="Read failed"; }
    finally { next=clock()+(error ? 3 : 12)*60000; active=null; }
  }
  return function merge(data,status) {
    if (!Array.isArray(data) || !data.length || data.some(r=>r?.product==="Gemini" && String(r.account)===account)) return;
    if (!active && next<=clock()) { tried=new Date(clock()).toISOString();active=sample(); }
    const last=history.at(-1);
    const read_at=last ? new Date(last.at).toISOString() : null;
    const common={product:"Gemini",account,read_at,error,stale:!last || clock()-last.at>MAX_AGE};
    for (const key of ["week","short"]) {
      const p=last?.[key], week=key==="week";
      data.push({...common,id:name+"-"+key,kind:week?"budget":"window",window_hours:week?168:5,
        used_pct:p ? Math.round(p.used*1000)/10 : null, resets_at:p ? new Date(p.reset).toISOString() : null,
        usable_pct:week ? limited(last?.week,last?.short) : null, recent_pct_per_hour:recent(history,key)});
    }
    if (Array.isArray(status?.sources)) {
      status.sources.push({name,label:"Gemini",account,read_at,tried_at:tried,error,
        every_minutes:12,next_at:active?null:new Date(next).toISOString()});
      if (active && !status.reading) status.reading=name;
    }
    if (Array.isArray(status?.finished)) status.finished.push(...finished);
  };
}
