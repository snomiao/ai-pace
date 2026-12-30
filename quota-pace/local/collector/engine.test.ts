import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { importHistory } from "./import.ts";
import { assertPrivate, clientEnv } from "./private.ts";
import { Collector, nextTurn } from "./engine.ts";
import { fallbackProfile, readConfig } from "./config.ts";
import { handler } from "../server.js";
import { consoleCredits, API_ONLY } from "./console.ts";
import { WEB, type Tab } from "./read.ts";
import { problem } from "./probe.ts";
import { expectedEnd, evaluate, HOUR } from "../pace.js";
import { projector } from "../reader.js";

const now=Date.parse("2032-04-15T00:00Z");
const iso=(h:number)=>new Date(now+h*HOUR).toISOString();
const sample={id:"chatgpt-0-week",kind:"budget",account:"0",product:"ChatGPT",limit:"Weekly",
  used_pct:43,window_hours:168,resets_at:iso(70),cards:[{name:"Full reset",count:1,expires_at:iso(1)}]};
const record={readings:[sample],read_at:iso(-.1),tried_at:iso(-.1),fails:0,error:"",next:now};
function init() {
  const folder=mkdtempSync(join(tmpdir(),"collector-test-")),dest=join(folder,"staged");
  const config={sources:{"chatgpt-0":10},messages:{file:"counts",count:[{who:"sample",product:"Doubao",account:"0"}]}};
  writeFileSync(join(folder,"config.json"),JSON.stringify(config));
  writeFileSync(join(folder,"counts"),JSON.stringify({to:"sample-22",ms:now-1000,content:"private body"})+"\n");
  const history=[[-1.1,41,70],[-.1,43,70],[-101,88,-98]].map(([hour,used,reset])=>JSON.stringify({
    at:iso(hour),source:"chatgpt-0",limits:[{id:sample.id,used_pct:used,resets_at:iso(reset)}]
  })).join("\n")+"\n";
  writeFileSync(join(folder,"history.jsonl"),history);
  writeFileSync(join(folder,"latest.json"),JSON.stringify({"chatgpt-0":record}));
  const result=importHistory(folder,dest,{"0":""});
  return {dest,folder,history,result};
}

test("import preserves history, final balances, message counts and original IDs without sampling",()=>{
  const {dest,folder,history,result}=init();
  expect(result.samples).toBe(3);
  expect(()=>importHistory(folder,dest,{"0":""})).toThrow();
  for(const name of ["config.json","latest.json","history.jsonl"]) {
    const file = join(dest,name);
    expect(() => assertPrivate(file)).not.toThrow();
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  }
  expect(readFileSync(join(dest,"history.jsonl"),"utf8")).toBe(history);
  let probes=0;
  const collector=new Collector(dest,async()=>{probes++;return {ok:false};},()=>now);
  const {data,status}=collector.snapshot();
  expect(data[0]).toMatchObject({id:sample.id,used_pct:43,left_pct:57,even_pct:58.3,resets_at:iso(70),
    cards:sample.cards,recent_pct_per_hour:2});
  expect(status.finished[0]).toMatchObject({left_pct:12});
  expect(JSON.stringify(data)).not.toContain("private body");
  expect(projector()(data,status,now).rows[1].messages).toEqual({hour:1,day:1});
  expect(probes).toBe(0);
});

test("explicit browser selection works for slot zero after moving, without leaking the service environment",()=>{
  const {dest}=init();
  const file=join(dest,"config.json");
  const config=JSON.parse(readFileSync(file,"utf8"));
  config.profiles["0"]="example@example.invalid";
  config.awaitingSignIn=["ant-0"];
  writeFileSync(file,JSON.stringify(config));
  expect(new Collector(dest).config.profiles["0"]).toEqual("example@example.invalid");
  expect(clientEnv()).not.toHaveProperty("RECHROME_URL");
  expect(clientEnv()).not.toHaveProperty("QUOTA_PACE_SLOTS");
  expect(clientEnv().PATH).toBeTruthy();
});

test("Ant MaaS waits for QR sign-in without probing, fabricating a balance or writing history",async()=>{
  const {dest,history}=init();
  const path=join(dest,"config.json");
  const config=JSON.parse(readFileSync(path,"utf8"));
  config.awaitingSignIn=["ant-0"];
  writeFileSync(path,JSON.stringify(config));
  let calls=0;
  const collector=new Collector(dest,async()=>{calls++;return {ok:false};},()=>now-1);
  expect(await collector.step()).toBe(false);
  const {data,status}=collector.snapshot();
  expect(status.sources.find(s=>s.name==="ant-0")).toMatchObject({label:"Ant MaaS",error:"Signed out",
    read_at:null,tried_at:null,next_at:null,every_minutes:null});
  expect(data.find(r=>r.product==="Ant MaaS")).toMatchObject({kind:"none",error:"Signed out",
    used_pct:null,left_pct:null,even_pct:null,resets_at:null,read_at:null,left:null});
  const ui=projector()(data,status,now);
  expect(ui.rows.find(r=>r.product==="Ant MaaS")).toMatchObject({label:"DeepSeek credits",
    used:null,error:"Signed out",balance:null,amount:null});
  expect(ui.sources.find(s=>s.product==="Ant MaaS")).toMatchObject({error:"Signed out",next:null});
  expect(calls).toBe(0);
  expect(readFileSync(join(dest,"history.jsonl"),"utf8")).toBe(history);
});

test("two Ant MaaS grants keep their own credit units, lifetimes and pace",()=>{
  const grants=[{hours:60,left:30},{hours:240,left:60}].map(({hours,left},i)=>({
    id:"grant-"+i,account:"0",product:"Ant MaaS",kind:"budget",window_hours:hours,read_at:iso(0),
    resets_at:iso(left),amount:{unit:"Credits",limit:80,used:20},used_pct:25
  }));
  const rows=projector()(grants,{sources:[],finished:[]},now).rows.map(r=>evaluate(r,now));
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({even:50,amount:{unit:"Credits",usable:60},start:now-30*HOUR});
  expect(rows[1]).toMatchObject({even:75,amount:{unit:"Credits",usable:60},start:now-180*HOUR});
});

test("a simultaneous request cannot collect twice, failures retain the last numbers through restart",async()=>{
  const {dest}=init();
  let clock=now, calls=0;
  const collector=new Collector(dest,async()=>++calls===1?{ok:true,readings:[{...sample,used_pct:50}]}:{ok:false,error:"untrusted"},()=>clock);
  expect(await Promise.all([collector.step(),collector.step()])).toEqual([true,false]);
  expect(await collector.step()).toBe(false);
  clock+=HOUR;
  expect(await collector.step()).toBe(true);
  const saved=new Collector(dest,undefined,()=>clock).snapshot();
  expect(saved.data[0]).toMatchObject({used_pct:50,stale:true,error:"Read failed",read_at:iso(0)});
  expect(saved.status.sources[0].next_at).toBe(new Date(clock+180000).toISOString());
  expect(readFileSync(join(dest,"history.jsonl"),"utf8").trim().split("\n")).toHaveLength(4);
  expect(calls).toBe(2);
  const end=Date.parse(sample.resets_at);
  expect(nextTurn(record as any,25,end-600000)).toBe(end-120000);
  expect(nextTurn(record as any,25,end)).toBe(end+60000);
  expect(nextTurn({...record,readings:[],fails:2,error:"Read failed"},25,now)).toBe(now+360000);
  expect(nextTurn({...record,readings:[],fails:1,error:"Signed out"},25,now)).toBe(now+1500000);
  expect(nextTurn({...record,readings:[],fails:7,error:"Read failed"},10,now)).toBe(now+600000);
});

test("fallback uses exact emails, never a machine-specific folder, a CLI, or the primary host again",()=>{
  const email="one@example.invalid";
  const cfg={browserFallbackHost:"backup",browserHosts:{"2":"Backup"},
    sources:{"claude-1":10,"chatgpt-1":25,"claude-2":10,"kimi-0":10,"codex-cli":10},
    profiles:{"0":"","1":"Profile 1","2":email},chatgptLogins:{"1":email}};
  for (const key of ["claude-1","claude-2","kimi-0","codex-cli","ant-0"])
    expect(fallbackProfile(cfg,key)).toBeUndefined();
  expect(fallbackProfile(cfg,"chatgpt-1")).toBe(email);
  expect(fallbackProfile({...cfg,chatgptLogins:{"1":"one"}},"chatgpt-1")).toBeUndefined();
  expect(fallbackProfile({...cfg,profiles:{"1":email}},"claude-1")).toBe(email);
  const {dest}=init();
  writeFileSync(join(dest,"config.json"),JSON.stringify({...cfg,browserFallbackHost:"-Jother"}));
  expect(()=>readConfig(dest)).toThrow("Invalid browser fallback host");
});

test("a failed browser read falls back once, commits once, and recovers on the primary",async()=>{
  const {dest,history}=init();
  const cfg={sources:{"chatgpt-0":10},profiles:{"0":"demo@example.invalid"},browserFallbackHost:"backup"};
  writeFileSync(join(dest,"config.json"),JSON.stringify(cfg));
  const calls:boolean[]=[];
  let clock=now;
  const c=new Collector(dest,async(_name,_signal,backup)=>{
    calls.push(backup);
    if (calls.length===1) throw Error("primary timed out");
    if (calls.length>3) return {ok:false,error:backup?"Account mismatch":"Signed out"};
    return {ok:true,readings:[{...sample,kind:"budget",used_pct:backup?55:60}]};
  },()=>clock);
  await c.step();
  expect(calls).toEqual([false,true]);
  expect(c.snapshot().data[0]).toMatchObject({used_pct:55,read_at:iso(0),error:""});
  const {data,status}=c.snapshot();
  expect(projector()(data,status,clock).sources[0].fallback).toBe(true);
  expect(JSON.stringify(status)).not.toMatch(/backup|example\.invalid/);
  clock+=HOUR;
  await c.step();
  expect(calls).toEqual([false,true,false]);
  expect(c.snapshot().status.sources[0].fallback).toBeUndefined();
  clock+=HOUR;
  await c.step();
  expect(calls).toEqual([false,true,false,false,true]);
  const saved=new Collector(dest,undefined,()=>clock);
  expect(saved.snapshot().data[0]).toMatchObject({used_pct:60,read_at:iso(1),error:"Signed out",stale:true});
  expect(saved.snapshot().status.sources[0]).toMatchObject({fallbackError:"Account mismatch"});
  expect(await saved.step()).toBe(false);
  expect(readFileSync(join(dest,"history.jsonl"),"utf8").slice(history.length).trim().split("\n")).toHaveLength(2);
});

test("enabling fallback catches a failed source before its next turn and retries a signed-out wallet",async()=>{
  const {dest}=init();
  const cfg={sources:{"deepseek-0":25},profiles:{"0":"test@example.invalid"},browserFallbackHost:"backup"};
  writeFileSync(join(dest,"config.json"),JSON.stringify(cfg));
  const note={...sample,id:"deepseek-0-chat",product:"DeepSeek",kind:"none" as const,used_pct:null,note:"沒有登入"};
  writeFileSync(join(dest,"latest.json"),JSON.stringify({"deepseek-0":{...record,readings:[note],next:now+600000}}));
  const c=new Collector(dest,async(_name,_signal,backup)=>({ok:true,readings:backup?
    [{...note,kind:"balance",note:"",left:"$12.00"}]:[note]}),()=>now);
  expect(await c.step()).toBeTrue();
  expect(c.snapshot().data[0]).toMatchObject({left:"$12.00",kind:"balance"});
  expect(await c.step()).toBeFalse();
});

test("a long primary interval cannot delay fallback past the freshness deadline",async()=>{
  const {dest}=init();
  const cfg={sources:{"chatgpt-0":60},profiles:{"0":"demo@example.invalid"},browserFallbackHost:"backup"};
  writeFileSync(join(dest,"config.json"),JSON.stringify(cfg));
  writeFileSync(join(dest,"latest.json"),JSON.stringify({"chatgpt-0":{...record,read_at:iso(0),next:now+HOUR}}));
  let clock=now+HOUR/2-1;
  const attempts:boolean[]=[];
  const c=new Collector(dest,async(_name,_signal,backup)=>{
    attempts.push(backup);
    return backup ? {ok:true,readings:[{...sample,kind:"budget"}]} : {ok:false,error:"Profile unavailable"};
  },()=>clock);
  expect(await c.step()).toBeFalse();
  clock++;
  expect(await c.step()).toBeTrue();
  expect(attempts).toEqual([false,true]);
  expect(c.snapshot().status.sources[0]).toMatchObject({fallback:true,next_at:iso(1),read_at:iso(.5)});
});

test("compatibility endpoints allow plain loopback only, never a proxied or cross-site request",async()=>{
  let calls=0;
  const local="127.0.0.1:56045",host="test.invalid",login="owner";
  const serve=handler({host,login},async()=>({rows:[]}),{},()=>{calls++;return {data:[sample],status:{polling:false}};});
  const req=(path:string,headers={})=>serve(new Request("http://"+local+path,{headers:{Host:local,...headers}}));
  for(const path of ["/data.json","/status.json"]) {
    for(const bad of [{Host:host,"Tailscale-User-Login":login},{Origin:"https://other.invalid"},
      {"X-Forwarded-Proto":"https"},{"X-Forwarded-For":"192.0.2.1"},{"Sec-Fetch-Site":"cross-site"}])
      expect((await req(path,bad)).status).toBe(403);
    expect((await req("/ai-pace/usage"+path)).status).toBe(403);
  }
  expect(calls).toBe(0);
  expect(await (await req("/data.json")).json()).toEqual([sample]);
  expect(await (await req("/status.json")).json()).toEqual({polling:false});
  expect(calls).toBe(2);
});

function mock(answers:Record<string,any>,storage={},paths:string[]=[]):Tab {
  const read=async (path:string)=>{
    paths.push(path);
    const value=answers[path];
    return typeof value==="number"?new Response(null,{status:value}):Response.json(value??{});
  };
  const evaluate=(fn:string)=>new Function("fetch","localStorage","return ("+fn+")()")(read,storage);
  return {open:async()=>{},evaluate,job:async js=>{
    try {return await evaluate("async()=>{"+js+"}");}
    catch(e){return {error:(e as Error).message};}
  }};
}

test("named ChatGPT sessions verify identity in the browser before touching any quota endpoint",async()=>{
  const answers={
    "/api/auth/session":{accessToken:"fixture",user:{email:"Reader@example.invalid"}},
    "/backend-api/wham/usage":{rate_limit:{primary_window:{used_percent:12,limit_window_seconds:18000}}},
    "/backend-api/wham/rate-limit-reset-credits":{}
  };
  for (const login of ["other","reader@elsewhere.invalid"]) {
    const paths:string[]=[];
    await expect(WEB.chatgpt(mock(answers,{},paths),"5",login)).rejects.toThrow("Account mismatch");
    expect(paths).toEqual(["/api/auth/session"]);
  }
  for (const login of ["reader","READER@example.invalid"]) {
    const rows=await WEB.chatgpt(mock(answers),"5",login);
    expect(rows[0]).toMatchObject({account:"5",product:"ChatGPT",used_pct:12,window_hours:5});
    expect(JSON.stringify(rows)).not.toMatch(/reader|fixture|@/i);
  }
});

test("a missing profile stays visible, retries at its interval and never acquires a guessed reading",async()=>{
  const {dest}=init();
  const file=join(dest,"config.json");
  const cfg={sources:{"chatgpt-5":25},profiles:{"5":"reader"},browserHosts:{"5":"owner@browser"},
    browserVia:{"5":"bridge"},chatgptLogins:{"5":"reader"}};
  writeFileSync(file,JSON.stringify(cfg));
  let clock=now,calls=0;
  const c=new Collector(dest,async()=>++calls===1 ? {ok:false,error:"Profile unavailable"} :
    {ok:true,readings:[{...sample,account:"5",id:"chatgpt-5-week"} as any]},()=>clock);
  expect(await c.step()).toBe(true);
  const {data,status}=c.snapshot();
  expect(projector()(data,status,clock).sources[0]).toMatchObject({error:"Profile unavailable",read:null});
  expect(data[0].used_pct).toBeNull();
  clock+=25*60000-1;
  expect(await c.step()).toBe(false);
  clock++;
  expect(await c.step()).toBe(true);
  expect(c.snapshot().data[0].used_pct).toBe(43);
  expect(calls).toBe(2);
  for(const bad of [{chatgptLogins:{}},{browserHosts:{}},{browserVia:{"5":"-o"}},{chatgptLogins:{"5":""}}]){
    writeFileSync(file,JSON.stringify({...cfg,...bad}));
    expect(()=>new Collector(dest)).toThrow();
  }
});

test("Claude API gifts are separate from subscriptions and paid balances, with a displayed expiry per grant",async()=>{
  const grant={granted_at:iso(-60),shown_expires_at:iso(60),expires_at:iso(120),
    granted_amount_minor_units:10000,remaining_amount_minor_units:7510};
  const answers={"/api/organizations":[{capabilities:["chat"],uuid:"unused"},{capabilities:["api"],uuid:"org"}],
    "/api/organizations/org/prepaid/credits":{amount:8610,amount_without_scoped_credits:1100,
      promo_tranches:[grant,{...grant,granted_at:iso(-20)}, {...grant,shown_expires_at:iso(-10)}]}};
  const rows=await consoleCredits(mock(answers),"8",now);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toMatchObject({product:"Claude API",kind:"budget",resets_at:iso(60),window_hours:120,
    note:API_ONLY,amount:{limit:100,used:24.9,usable:75.1}});
  expect(rows[1].id).not.toBe(rows[0].id);
  expect(rows[2]).toMatchObject({kind:"balance",left:"$11.00",used_pct:null,resets_at:null});
  expect(JSON.stringify(rows)).not.toContain("org");
  await expect(consoleCredits(mock({"/api/organizations":403}),"8")).rejects.toThrow("Signed out");
});

test("no signed-out or expired-token quota requests to bearer endpoints",async()=>{
  const paths:string[]=[];
  await WEB.deepseek(mock({}, {},paths),"8");
  const expired="test."+Buffer.from(JSON.stringify({exp:1})).toString("base64url")+".test";
  await WEB.deepseek(mock({}, {userToken:JSON.stringify({value:expired})},paths),"8");
  await expect(WEB.kimi(mock({}, {access_token:"malformed"},paths),"8")).rejects.toThrow();
  expect(paths).toEqual([]);
  await expect(WEB.chatgpt(mock({},{},paths),"8")).rejects.toThrow();
  expect(paths).toEqual(["/api/auth/session"]);
});

test("diagnostic messages never carry raw browser errors",()=>{
  expect(problem(new Error("Browser eval unavailable"))).toBe("Browser eval unavailable");
  expect(problem(new Error("Unexpected private data"))).toBe("Read failed");
  expect(problem(new Error("status 401 for private account"))).toBe("Signed out");
  expect(problem(new SyntaxError("private data"))).toBe("Invalid data");
});

test("forecast clocks choose the short trend, average or unused amount without inventing an end",()=>{
  const row=(used:number,recent:number|null,remaining=84)=>evaluate({kind:"budget",used,hours:168,reset:now+remaining*HOUR,read:now,recent},now);
  expect(expectedEnd(row(75,5),now)).toMatchObject({end:now+5*HOUR,speed:5,basis:"Last 2h"});
  expect(expectedEnd(row(75,null),now)).toMatchObject({end:now+28*HOUR,basis:"Window avg"});
  expect(expectedEnd(row(30,1,10),now)).toMatchObject({status:"Unused",left:60,basis:"Last 2h"});
  expect(expectedEnd(row(0,0),now).end).toBeUndefined();
  expect(expectedEnd({...row(75,1),stale:true},now).status).toBe("Unavailable");
});
