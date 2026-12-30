import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clientEnv } from "./private.ts";
import { mergeClaude, statusBatch, type ClaudeBatch, type StatusReading } from "./cli.ts";
import { atomic, fallbackProfile, HOME, privateDir, readConfig, type Config } from "./config.ts";
import { evaluate, finished, mergeShared, sharedWindow, order, STALE_MINUTES, type Dated, type Point, type Reading } from "./pace.ts";

const minute = 60_000;
const labels: Record<string,string> = {claude:"Claude",chatgpt:"ChatGPT",console:"Claude API",
  grok:"Grok",gemini:"Gemini",google:"Google One",kimi:"Kimi",deepseek:"DeepSeek",codex:"Codex CLI",agy:"Antigravity CLI",ant:"Ant MaaS"};
type State = {readings:Reading[];read_at:string|null;tried_at:string|null;error:string;fails:number;next:number;
  fallback?:boolean;fallbackError?:string;accounts?:ClaudeBatch};
type Sample = {at:string;source:string;limits:Pick<Reading,"id"|"used_pct"|"resets_at"|"left">[]};
type Attempt = {ok:boolean;readings?:Reading[];error?:string;accounts?:ClaudeBatch;status?:StatusReading|null};
const nativeClaude=(name:string)=>name==="claude-cli" || name==="claude-ssh";
const isCli=(name:string)=>/-(cli|ssh)$/.test(name);
type Probe = (name:string, signal:AbortSignal, fallback:boolean) => Promise<Attempt>;

// DeepSeek reports a signed-out wallet as a note on its unmetered chat row.
const signedOut = (rows:Reading[]) => rows.some(r =>
  r.product === "DeepSeek" && r.kind === "none" && r.note?.includes("沒有登入"));
const failure = (error?:string) => error && ["Signed out","Profile unavailable","Account mismatch"].includes(error)
  ? error : "Read failed";

export function nextTurn(source: State, every: number, now: number) {
  if (["Signed out","Account mismatch","Profile unavailable"].includes(source.error)) return now+every*minute;
  // Transient browser failures back off gradually, bounded by this site's
  // normal interval. A long window should not hide a recovered login.
  const delay=source.fails ? Math.min(every,3*2**(source.fails-1)) : every;
  let next=now+delay*minute;
  for (const r of source.readings) {
    if (!r.resets_at) continue;
    const end=Date.parse(r.resets_at);
    for (const time of [end-2*minute,end+minute]) if (time>now+minute/2 && time<next) next=time;
  }
  return next;
}

async function probe(name: string, signal: AbortSignal, fallback:boolean) {
  const env:Record<string,string>={ ...clientEnv(), QUOTA_PACE_HOME:HOME, QUOTA_PACE_POLL:"1" };
  const child=Bun.spawn([process.execPath, join(import.meta.dir,"probe.ts"),name,...(fallback?["--fallback"]:[])],{
    cwd:HOME, env, signal, stdin:"ignore", stdout:"pipe", stderr:"ignore", timeout:name.startsWith("kimi-")?300000:180000
  });
  const result=await new Response(child.stdout).text();
  if (await child.exited !== 0) throw Error("Probe failed");
  return JSON.parse(result);
}

// Keep aggregate counts only. No message text enters the state files or feed.
function messageCounts(config: Config, now: number) {
  const data=config.messages;
  if (!data) return [];
  const counts=data.count.map(c=>({...c,hour:0,day:0}));
  let available=true;
  try {
    for (const line of readFileSync(data.file,"utf8").split("\n")) {
      if (!line) continue;
      try {
        const {to,ms}=JSON.parse(line);
        if (typeof to!=="string" || !Number.isFinite(ms) || ms<=now-1440*minute || ms>now) continue;
        for (const c of counts) if (to===c.who || to.replace(/-\d+$/,"")===c.who) {
          c.day++;
          if (ms>now-60*minute) c.hour++;
        }
      } catch { /* ignore a partial last line */ }
    }
  } catch {available=false;}
  return counts.map(({account,product,hour,day}):Dated=>({
    read_at:new Date(now).toISOString(),reading:{id:product.toLowerCase()+"-"+account+"-room", product,account,
      kind:"none",limit:"沒有公布上限",window_hours:null,used_pct:null,resets_at:null,
      note:available?"房間自己的紀錄：最近 1 小時送了 "+hour+" 則給它，最近 24 小時 "+day+" 則":"現在也讀不到房間自己的紀錄"}
  }));
}

export class Collector {
  dir:string;
  config:Config;
  state:Record<string,State>={};
  points=new Map<string,Point[]>();
  current="";
  currentCli="";
  clock:()=>number;
  probe:Probe;
  controller=new AbortController();
  active=false;
  counted:{time:number;rows:Dated[]}|null=null;
  gifts=new Map<string,Reading>();
  constructor(dir=HOME, run:Probe=probe, clock=Date.now) {
    privateDir(dir);
    this.dir=dir;
    this.probe=run;
    this.clock=clock;
    this.config=readConfig(dir);
    const file=join(dir,"latest.json");
    const saved=existsSync(file)?JSON.parse(readFileSync(file,"utf8")):{};
    for (const [name,every] of Object.entries(this.config.sources)) {
      const s: State=saved[name] ?? {readings:[],read_at:null,tried_at:null,error:"",fails:0,next:0};
      if (!Number.isFinite(s.next) || !s.next) s.next=s.read_at?Date.parse(s.read_at)+every*minute:0;
      if (s.error && s.tried_at && Number.isFinite(Date.parse(s.tried_at)))
        s.next=nextTurn(s,every,Date.parse(s.tried_at));
      s.next=this.checkTime(name,s);
      this.state[name]=s;
    }
    const history=join(dir,"history.jsonl");
    if (existsSync(history)) for (const line of readFileSync(history,"utf8").split("\n")) {
      if (!line) continue;
      try {this.remember(JSON.parse(line));} catch { /* ignore incomplete history entries */ }
    }
  }
  private checkTime(name:string, s:State) {
    if (!fallbackProfile(this.config,name)) return s.next;
    // Catch up immediately when fallback is enabled, then respect retry backoff.
    if (s.error || signedOut(s.readings)) return s.fallbackError ? s.next : 0;
    // A long interval or an imported schedule can otherwise leave a healthy
    // source stale before its next check. Try the primary first at that point.
    const read = Date.parse(s.read_at ?? "");
    return Number.isFinite(read) ? Math.min(s.next,read+STALE_MINUTES*minute) : 0;
  }
  remember(line:Sample) {
    for (const r of line.limits) {
      if (r.used_pct===null || !r.resets_at) continue;
      const at=Date.parse(line.at), resets=Date.parse(r.resets_at);
      if (![at,resets,r.used_pct].every(Number.isFinite) || at>resets) continue;
      const points=this.points.get(r.id) ?? [];
      points.push({at,used:r.used_pct,resets});
      this.points.set(r.id,points);
      if (/^console-\d+-gift-/.test(r.id)) this.gifts.set(r.id,{
        ...r,account:r.id.split("-")[1],product:"Claude API",limit:"API gift credit",kind:"budget",window_hours:null
      });
    }
  }
  snapshot(now=this.clock()) {
    const web:Dated[]=[], tools:Dated[]=[], failed=new Map<string,Pick<State,"tried_at"|"error">>();
    const known = new Map(this.gifts);
    const sources=Object.entries(this.state).filter(([name])=>name!=="cswap-cli" && !nativeClaude(name)).map(([name,s])=>{
      const [site,slot]=name.split("-");
      const account=slot==="cli" || slot==="ssh"?"":slot, product=labels[site];
      const pending:Reading={id:name,product,account,kind:"none",limit:"Waiting for reading",used_pct:null,window_hours:null,resets_at:null};
      for (const r of s.readings.length || !account ? s.readings : [pending]) {
        known.set(r.id,r);
        (site==="codex"?tools:web).push({reading:r,read_at:s.read_at??""});
        if (s.error) failed.set(r.id,s);
      }
      const cliSlot=site==="agy" ? /^(\d{1,2})-(?:gemini|3p)$/.exec(s.readings[0]?.account??"")?.[1]
        : site==="codex" && s.readings[0]?.account;
      return {name,label:product,account:cliSlot && /^\d+$/.test(cliSlot)?cliSlot:account,
        read_at:s.read_at,tried_at:s.tried_at,error:s.error,
        ...(site==="codex" && !s.error && {quota:s.readings.map(r=>({hours:r.window_hours,used:r.used_pct}))}),
        ...(s.fallback && {fallback:true}),
        ...(s.fallbackError && {fallbackError:s.fallbackError}),
        next_at:s.next?new Date(s.next).toISOString():null,every_minutes:this.config.sources[name] as number|null};
    });
    const swap=this.state["cswap-cli"];
    if (swap) for (const slot of Object.keys(this.config.cswap!.accounts)) {
      const sample=swap.accounts?.[slot];
      const error=swap.error || sample?.error || "";
      if (sample && !error) mergeClaude(web,sample,now);
      sources.push({name:"cswap-"+slot,label:"Claude Code",account:slot,
        read_at:sample?.read_at??null,tried_at:swap.tried_at,error,
        next_at:swap.next?new Date(swap.next).toISOString():null,every_minutes:this.config.sources["cswap-cli"],
        ...(!error && sample && {quota:sample.readings.map(r=>({hours:r.window_hours,used:r.used_pct}))})});
    }
    for (const name of ["claude-cli","claude-ssh"]) {
      const s=this.state[name];
      if (!s) continue;
      const [slot,sample]=Object.entries(s.accounts??{})[0]??["",null];
      if (sample && !s.error) mergeClaude(web,sample,now);
      sources.push({name,label:"Claude Code",account:slot,error:s.error,read_at:s.read_at,tried_at:s.tried_at,
        next_at:s.next?new Date(s.next).toISOString():null,every_minutes:this.config.sources[name],
        ...(sample && !s.error && {quota:sample.readings.map(r=>({hours:r.window_hours,used:r.used_pct}))})});
    }
    // A QR login belongs to the owner. Keep waiting sources out of the
    // sampling queue and history, with no invented balance or check time.
    for (const name of new Set(this.config.awaitingSignIn)) {
      const [site,account]=name.split("-");
      const product=labels[site];
      const error="Signed out";
      const id=name+"-credits";
      sources.push({name,label:product,account,error,read_at:null,tried_at:null,next_at:null,every_minutes:null});
      failed.set(id,{error,tried_at:null});
      web.push({read_at:"",reading:{id,account,product,limit:"DeepSeek credits",
        kind:"none",used_pct:null,window_hours:null,resets_at:null}});
    }
    const all=mergeShared(web,tools,"Codex CLI");
    if (!this.counted || now-this.counted.time>=30000)
      this.counted={time:now,rows:messageCounts(this.config,now)};
    for (const extra of this.counted.rows) {
      const c=extra.reading;
      const same=all.filter(({reading:r})=>r.product===c.product && r.account===c.account);
      const silent=same.find(({reading:r})=>r.kind==="none");
      if (silent) silent.reading={...silent.reading,note:[silent.reading.note,c.note].filter(Boolean).join("；")};
      else if (!same.length) all.push(extra);
    }
    const data=order(all.map(({reading:r,read_at})=>{
      const fail=failed.get(r.id);
      return evaluate(r,{now,read_at:read_at||null,points:this.points.get(r.id),
        error:!r.via && fail && (fail.tried_at ?? "")>=read_at ? fail.error : ""});
    }));
    const past=[...this.points].flatMap(([id,p])=>{
      const r=known.get(id);
      return r?.kind==="budget"?finished(p,now).slice(0,4).map(w=>({
        id,account:r.account,product:r.product,limit:r.limit,...w,left_pct:Math.round((100-w.used_pct)*10)/10
      })):[];
    }).sort((a,b)=>b.resets_at.localeCompare(a.resets_at)).slice(0,12);
    return {data,status:{now:new Date(now).toISOString(),reading:this.current||this.currentCli,
      ...(this.current && this.currentCli && {reading_cli:this.currentCli}),sources,finished:past,polling:this.active}};
  }

  private record(source:string,at:string,readings:Reading[]) {
    // The graph, recent speed and displayed percentage must refer to the
    // same subscription even when multiple CLI hosts report in one cycle.
    if (source.startsWith("codex-")) {
      const web=Object.values(this.state).flatMap(s=>s.readings.filter(r=>r.product==="ChatGPT")
        .map(reading=>({reading,read_at:s.read_at??""})));
      readings=readings.map(reading=>{
        const match=sharedWindow(web,{reading,read_at:at});
        return match ? {...reading,id:match.reading.id} : reading;
      });
    }
    const sample={at,source,limits:readings.map(({id,used_pct,resets_at,left})=>
      ({id,used_pct,resets_at,...(left?{left}:{})}))};
    appendFileSync(join(this.dir,"history.jsonl"),JSON.stringify(sample)+"\n",{mode:0o600});
    this.remember(sample);
  }

  private recordClaude(name:string,s:State,accounts:ClaudeBatch,now:number) {
    for (const [slot,sample] of Object.entries(accounts)) {
      const prior=s.accounts?.[slot];
      if (!sample.read_at) {
        sample.read_at=prior?.read_at??null;
        continue;
      }
      // A cache hit is not a new sample. Only add windows that would
      // actually contribute to the matching subscription's chart.
      if (prior?.read_at && sample.read_at<=prior.read_at) {
        if (sample.read_at<prior.read_at) accounts[slot]=prior;
        continue;
      }
      const primary=this.state["claude-"+slot];
      const rows=primary.readings.map(reading=>({reading,read_at:primary.read_at??""}));
      mergeClaude(rows,sample,now);
      const used=rows.filter(d=>d.reading.via).map(d=>d.reading);
      if (used.length) this.record(name==="cswap-cli"?"cswap-"+slot:name,sample.read_at,used);
    }
    s.accounts=accounts;
    s.read_at=Object.values(accounts).map(a=>a.read_at).filter(Boolean).sort().at(-1)??s.read_at;
    s.error="";
    s.fails=0;
  }

  // Only one probe can use Chrome, and at most one CLI can run alongside
  // it. A slow remote tab must not block a passive status line for minutes.
  // Commits remain synchronous. HTTP handlers only inspect snapshots.
  async step(queue?:"browser"|"cli") {
    if (this.controller.signal.aborted || (queue!=="cli" && this.current) ||
        (queue!=="browser" && this.currentCli)) return false;
    const due=Object.entries(this.state).filter(([name,s])=>s.next<=this.clock() &&
      (!queue || isCli(name)===(queue==="cli"))).sort((a,b)=>a[1].next-b[1].next)[0];
    if (!due) return false;
    const [name,s]=due;
    const busy=isCli(name)?"currentCli":"current";
    this[busy]=name;
    try {
      const eligible = fallbackProfile(this.config,name);
      const attempt = async (fallback:boolean):Promise<Attempt> => {
        try {
          const result = await this.probe(name,this.controller.signal,fallback);
          if (eligible && result.readings && signedOut(result.readings)) return {ok:false,error:"Signed out"};
          return result;
        } catch { return {ok:false,error:"Read failed"}; }
      };
      let response = await attempt(false);
      if (this.controller.signal.aborted) return false;
      // Give the primary every scheduled turn. Retry only the failed source,
      // sequentially, and commit at most one observation for this slot.
      const retry = !!eligible && !(response.ok && response.readings?.length);
      let fallbackError;
      if (retry) {
        const backup = await attempt(true);
        if (backup.ok && backup.readings?.length) response = backup;
        else fallbackError = failure(backup.error);
      }
      if (this.controller.signal.aborted) return false;
      const now=this.clock(), at=new Date(now).toISOString();
      s.tried_at=at;
      if (nativeClaude(name) && response.ok && response.status!==undefined) {
        const web=Object.entries(this.state).filter(([k])=>/^claude-\d+$/.test(k)).flatMap(([,v])=>v.readings);
        try { response.accounts=statusBatch(response.status,web,now); }
        catch { response={ok:false,error:"Account mismatch"}; }
      }
      if ((name==="cswap-cli" || nativeClaude(name)) && response.ok && response.accounts) {
        this.recordClaude(name,s,response.accounts,now);
      } else if (response.ok && response.readings?.length) {
        this.record(name,at,response.readings);
        Object.assign(s,{readings:response.readings,read_at:at,error:"",fails:0,fallback:retry});
      } else {
        s.error=failure(response.error);
        // A newly configured backup has not accumulated the primary's failures.
        s.fails=retry && !s.fallbackError ? 1 : s.fails+1;
      }
      s.fallbackError=fallbackError;
      s.next=nextTurn(s,this.config.sources[name],now);
      s.next=this.checkTime(name,s);
      atomic(join(this.dir,"latest.json"),JSON.stringify(this.state));
      return true;
    } finally {this[busy]="";}
  }

  async start() {
    if (this.active) throw Error("Already running");
    this.active=true;
    const poll=async(queue:"browser"|"cli")=>{
      while (!this.controller.signal.aborted) {
        const read=await this.step(queue).catch(()=>{this.active=false; this.controller.abort(); return false;});
        if (this.controller.signal.aborted) break;
        await Bun.sleep(read?5000:2000);
      }
    };
    await Promise.all([poll("browser"),poll("cli")]);
    this.active=false;
  }
  stop() {this.controller.abort();}
}
