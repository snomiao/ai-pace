import {expect,test} from "bun:test";
import {mkdtempSync,writeFileSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {agyReadings,agySlot,cswapReadings,mergeClaude,statusBatch} from "./cli.ts";
import {capture,readStatus} from "./claude-status.mjs";
import {cswapCommand,cliCommand} from "./ssh.ts";
import {Collector} from "./engine.ts";
import {codexSlot} from "./read.ts";
import {privateDir} from "./config.ts";
import {projector} from "../reader.js";
import {evaluate,fiveHourFor,HOUR} from "../pace.js";

const now=Date.parse("2030-06-02T12:00:00Z");
const iso=(n:number)=>new Date(now+n*HOUR).toISOString();
const accounts={"1":"one@example.invalid","2":"two@example.invalid"};
const account={email:"ONE@example.invalid",usageStatus:"ok",usageFetchedAt:iso(-.1),usage:{
  sevenDay:{pct:42,resetsAt:iso(72)},fiveHour:{pct:20,resetsAt:iso(4)}
}};
const batch=(...rows:unknown[])=>cswapReadings({schemaVersion:1,accounts:rows},accounts,now);

const statusInput={session_id:"PRIVATE",workspace:{current_dir:"PRIVATE"},rate_limits:{
  seven_day:{used_percentage:47,resets_at:Date.parse(iso(72))/1000},
  five_hour:{used_percentage:0,resets_at:Date.parse(iso(4))/1000}
}};

test("a slow browser cannot block CLI updates or start a second browser",async()=>{
  const dir=join(mkdtempSync(join(tmpdir(),"queues-pace-")),"private");
  privateDir(dir);
  writeFileSync(join(dir,"config.json"),JSON.stringify({sources:{"claude-1":10,"claude-cli":2},
    profiles:accounts}),{mode:0o600});
  let finish!:()=>void;
  const slow=new Promise<void>(resolve=>{finish=resolve});
  const c=new Collector(dir,async name=>{
    if (name==="claude-cli") return {ok:true,status:null};
    await slow;
    return {ok:true,readings:batch(account)[1].readings};
  },()=>now);
  const browser=c.step("browser");
  const cli=c.step("cli");
  const {data,status}=c.snapshot();
  expect(projector()(data,status,now).sources.every(s=>s.active)).toBeTrue();
  expect(await c.step("browser")).toBeFalse();
  expect(await cli).toBeTrue();
  expect(c.current).toBe("claude-1");
  finish();
  expect(await browser).toBeTrue();
  const saved=JSON.parse(readFileSync(join(dir,"latest.json"),"utf8"));
  expect(saved["claude-cli"].tried_at).toBe(iso(0));
  expect(saved["claude-1"].read_at).toBe(iso(0));
});

test("Claude status line saves only limits, ignores redraws and missing or expired windows",()=>{
  const file=join(mkdtempSync(join(tmpdir(),"status-pace-")),"status.json");
  expect(capture({},file,now)).toBe("");
  expect(readStatus(file)).toBeNull();
  expect(capture(statusInput,file,now)).toBe("Weekly 47% · 5h 0%");
  capture(statusInput,file,now+10000);
  expect(readStatus(file).at).toBe(now);
  expect(readFileSync(file,"utf8")).not.toContain("PRIVATE");
  expect(capture({rate_limits:{seven_day:{used_percentage:101,resets_at:now/1000+1},
    five_hour:{used_percentage:45,resets_at:now/1000}}},file,now)).toBe("");
  const sample=readStatus(file),web=batch(account)[1].readings;
  const match=statusBatch(sample,[...web,{...web[0],id:"claude-1-duet"}],now);
  expect(match[1].readings.map(r=>r.used_pct)).toEqual([47,0]);
  expect(statusBatch(sample,web,now+HOUR)).toEqual({});
  expect(statusBatch(sample,web,now-HOUR)).toEqual({});
  expect(()=>statusBatch(sample,[],now)).toThrow("Account mismatch");
  expect(()=>statusBatch(sample,[...web,{...web[0],id:"claude-2-week",account:"2"}],now)).toThrow("Account mismatch");
  expect(()=>cliCommand("codex","-oBadOption")).toThrow();
  expect(cliCommand("claude","host").at(-1)).toEndWith("--read");
});

test("passive CLI reports idle, updates a known slot once and ages out without altering web data",async()=>{
  const dir=join(mkdtempSync(join(tmpdir(),"cli-pace-")),"private");
  privateDir(dir);
  writeFileSync(join(dir,"config.json"),JSON.stringify({sources:{"claude-ssh":2,"claude-1":10},
    profiles:accounts,cliHost:"example.invalid"}),{mode:0o600});
  const file=join(dir,"status.json");
  let clock=now;
  const c=new Collector(dir,async()=>({ok:true,status:readStatus(file)}),()=>clock);
  Object.assign(c.state["claude-1"],{next:now+2*HOUR,read_at:iso(-.1),
    readings:batch(account)[1].readings.map(r=>({...r,via:undefined}))});
  const report=()=>{const {data,status}=c.snapshot();return projector()(data,status,clock)};
  expect(await c.step()).toBeTrue();
  expect(report().sources.find(s=>s.passive)).toMatchObject({remote:true,error:"",read:null});
  capture(statusInput,file,clock);
  clock+=HOUR/10;
  await c.step();
  expect(report().rows.find(r=>r.kind==="budget")).toMatchObject({used:47,via:"Claude Code",read:now});
  clock+=HOUR/10;
  await c.step();
  expect(readFileSync(join(dir,"history.jsonl"),"utf8").trim().split("\n")).toHaveLength(1);
  clock+=HOUR;
  await c.step();
  expect(report().rows.find(r=>r.kind==="budget")).toMatchObject({used:42,stale:true});
});

test("cswap selects by full address, collapses aliases and never revives untrusted caches",()=>{
  const s=batch(account,{...account,number:42},{email:accounts[2],usageStatus:"keychain_unavailable",
    lastGoodUsage:account.usage,lastGoodFetchedAt:iso(-.2)});
  expect(s[1].read_at).toBe(iso(-.1));
  expect(s[1].readings.map(x=>x.used_pct)).toEqual([42,20]);
  expect(s[2]).toEqual({error:"Keychain unavailable",readings:[],read_at:null});
  expect(JSON.stringify(s)).not.toContain("@");
  expect(batch({...account,email:"one@elsewhere.invalid"})[1].error).toBe("Account mismatch");
  expect(batch(account,{...account,usage:{sevenDay:{pct:90,resetsAt:iso(12)}}})[1].error).toBe("Account mismatch");
  for (const usageFetchedAt of [iso(-1),iso(1),null,undefined])
    expect(batch({...account,usageFetchedAt})[1].readings).toBeEmpty();
  expect(()=>cswapCommand("-oProxyCommand=bogus")).toThrow();
  expect(cswapCommand("example.invalid").at(-1)).toEndWith("exec cswap list --json");
});

test("two Codex readers use verified slots for both the live row and its chart after a shared reset",async()=>{
  expect(codexSlot("ONE@example.invalid",accounts)).toBe("1");
  expect(codexSlot("one@wrong.invalid",accounts)).toBeUndefined();
  expect(codexSlot(accounts[1],{...accounts,"3":accounts[1]})).toBeUndefined();
  const dir=join(mkdtempSync(join(tmpdir(),"codex-pace-")),"private");
  privateDir(dir);
  writeFileSync(join(dir,"config.json"),JSON.stringify({profiles:accounts,chatgptLogins:accounts,
    cliHost:"example.invalid",sources:{"codex-cli":10,"codex-ssh":10,"chatgpt-1":20,"chatgpt-2":20}}),{mode:0o600});
  const week={kind:"budget" as const,limit:"Weekly",window_hours:168,resets_at:iso(72)};
  let clock=now;
  const c=new Collector(dir,async name=>{
    const account=name==="codex-cli"?"2":"1";
    return {ok:true,readings:[{...week,id:name+"-week",account,product:"Codex CLI",used_pct:account==="2"?61:20}]};
  },()=>clock);
  for (const slot of ["1","2"]) Object.assign(c.state["chatgpt-"+slot],{next:now+HOUR,read_at:iso(-.3),
    readings:[{...week,id:"chatgpt-"+slot+"-week",account:slot,product:"ChatGPT",used_pct:10}]});
  await c.step();
  await c.step();
  const {data,status}=c.snapshot();
  const report=projector()(data,status,clock);
  expect(report.rows).toHaveLength(2);
  for (const [account,used] of [["1",20],["2",61]] as const) {
    expect(data.find(r=>r.account===account)).toMatchObject({used_pct:used,via:"Codex CLI"});
    expect(c.points.get("chatgpt-"+account+"-week")?.map(p=>p.used)).toEqual([used]);
    expect(report.sources.find(s=>s.product==="Codex CLI" && s.slot===account)?.quota).toEqual([{hours:168,used}]);
  }
  c.state["codex-ssh"].readings[0].account="unmatched-remote";
  expect(c.snapshot().data).toHaveLength(3);
  expect(JSON.stringify(report)).not.toContain("@");
});

test("only newer matching CLI windows update Claude and preserve the web card observation",()=>{
  const sample=batch(account)[1];
  const cards=[{name:"Weekly",count:1,expires_at:iso(24)}];
  const rows=[{read_at:iso(-.2),reading:{...sample.readings[0],used_pct:40,via:undefined,cards}}];
  mergeClaude(rows,sample,now);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({read_at:iso(-.1),reading:{used_pct:42,cards,via:"cswap"}});
  const later=[{read_at:iso(0),reading:{...sample.readings[0],used_pct:48}}];
  mergeClaude(later,sample,now);
  expect(later[0].reading.used_pct).toBe(48);
  const different=[{read_at:iso(-.4),reading:{...sample.readings[0],resets_at:iso(60),used_pct:68}}];
  mergeClaude(different,sample,now);
  expect(different[0].reading.used_pct).toBe(68);
});

test("one cswap poll covers multiple slots, keeps timestamps on cache hits and shows independent status",async()=>{
  const dir=join(mkdtempSync(join(tmpdir(),"cli-pace-")),"private");
  privateDir(dir);
  writeFileSync(join(dir,"config.json"),JSON.stringify({sources:{"cswap-cli":10,"claude-1":10,"claude-2":10},
    profiles:accounts,cswap:{accounts}}),{mode:0o600});
  let clock=now;
  const c=new Collector(dir,async()=>({ok:true,accounts:batch(account)}),()=>clock);
  c.state["claude-1"].next=c.state["claude-2"].next=now+HOUR;
  expect(await c.step()).toBeTrue();
  clock+=HOUR/6;
  expect(await c.step()).toBeTrue();
  const history=readFileSync(join(dir,"history.jsonl"),"utf8").trim().split("\n");
  expect(history).toHaveLength(1);
  expect(JSON.parse(history[0]).at).toBe(iso(-.1));
  const {data,status}=c.snapshot();
  const report=projector()(data,status,clock);
  expect(report.rows.find(r=>r.kind==="budget")).toMatchObject({via:"cswap",read:Date.parse(iso(-.1)),cardSource:{read:null}});
  expect(report.sources.filter(r=>r.product==="Claude Code").map(r=>r.error)).toEqual(["","Account mismatch"]);
  expect(JSON.stringify(report)).not.toContain("@");
});

const payload=(buckets:object[])=>({status:"SUCCESS",command:{name:"usage",data:{groups:[{buckets}]}}});
test("agy matches only one signed-in slot and keeps web, model groups and histories distinct",()=>{
  const email="person@example.invalid";
  const status="Signed in as Person@example.invalid (Google OAuth).";
  const slot=agySlot(status,{"0":"Profile 1","2":email});
  expect(slot).toBe("2");
  expect(agySlot(status,{"0":email,"1":email})).toBeUndefined();
  expect(agySlot(status,{"2":"someone@example.invalid"})).toBeUndefined();
  expect(agySlot("not signed in",{"0":email})).toBeUndefined();
  const data=payload([
    {id:"gemini-weekly",window:"weekly",remaining_fraction:0,reset_time:iso(60)},
    {id:"gemini-5h",window:"5h",remaining_fraction:1,disabled:true},
    {id:"3p-weekly",window:"weekly",remaining_fraction:.7,reset_time:iso(50)},
    {id:"3p-5h",window:"5h",remaining_fraction:.8,reset_time:iso(3)},
  ]);
  const raw=agyReadings(data,now,slot);
  expect(raw[0].id).not.toBe(agyReadings(data,now,"3")[0].id);
  const rows=projector()(raw.map(r=>({...r,read_at:iso(0)})),{},now).rows;
  expect(rows[0]).toMatchObject({slot:"2",model:"Gemini",used:100,fiveHourDisabled:true});
  expect(fiveHourFor(rows[0],rows)).toBeUndefined();
  expect(fiveHourFor(rows[1],rows)?.model).toBe("Claude + GPT");
  expect(JSON.stringify(rows)).not.toContain(email);
});
test("agy parses remaining fractions, ignores disabled buckets and keeps each model group's own five-hour limit",()=>{
  const raw=agyReadings(payload([
    {id:"gemini-weekly",window:"weekly",remaining_fraction:.6,reset_time:iso(60)},
    {id:"gemini-5h",window:"5h",remaining_fraction:.75,reset_time:iso(2)},
    {id:"3p-weekly",window:"weekly",remaining_fraction:1},
    {id:"3p-5h",window:"5h",remaining_fraction:0,disabled:true},
    {id:"unknown-weekly",window:"weekly",remaining_fraction:0},
  ]),now);
  expect(raw.map(r=>r.used_pct)).toEqual([40,25,0]);
  const rows=projector()(raw.map(r=>({...r,read_at:iso(0)})),{},now).rows.map(r=>evaluate(r,now));
  expect(fiveHourFor(rows[0],rows)?.used).toBe(25);
  expect(fiveHourFor(rows[2],rows)).toBeUndefined();
  expect(rows[2]).toMatchObject({state:"waiting",reset:null,product:"Antigravity CLI"});
  for(const value of [null,-1,"0.3",1.1])
    expect(()=>agyReadings(payload([{id:"gemini-5h",window:"5h",remaining_fraction:value}]),now)).toThrow();
});
