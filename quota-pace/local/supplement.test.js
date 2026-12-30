import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, unlinkSync, rmdirSync } from "node:fs";
import { privateDir } from "./collector/private.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pools } from "./gemini-probe.js";
import { extraGemini, labels, identitySettings } from "./supplement.js";
import { handler } from "./server.js";
import { HOUR } from "./pace.js";
const at=Date.parse("2030-02-08T03:00:00Z");
const week={used:.2,left:800,reset:at+9*HOUR};
const short={used:.6,left:40,reset:at+HOUR};

test("Gemini probe emits only the two numeric pool readings",()=>{
  const model=(poolType,reading)=>({poolType,percentageUsed:reading.used,remainingCredits:String(reading.left),
    gxu:{windowRefreshesAt:new Date(reading.reset).toISOString()},privateName:"private"});
  const sample=JSON.stringify([model("WEEKLY",week),model("FIVE_HOUR",short),model("OTHER",short)]);
  expect(pools(sample)).toEqual({week,short});
  expect(pools(JSON.stringify(sample))).toEqual({week,short});
  expect(pools("Sign in")).toEqual({});
  expect(pools(JSON.stringify(model("WEEKLY",{...week,used:4})))).toEqual({});
});

test("supplement only reads a missing Gemini profile and caches its limits independently",async()=>{
  let clock=at,calls=0;
  const merge=extraGemini("8","test",async()=>{
    calls++;
    if(calls===2) return {signedOut:true};
    return {week,short};
  },()=>clock);
  const existing=[{product:"Gemini",account:"8"}];
  merge(existing,{});
  expect(calls).toBe(0);
  expect(existing).toHaveLength(1);
  const read=()=>{
    const data=[{product:"Gemini",account:"0"}],status={sources:[],finished:[]};
    merge(data,status);
    return {rows:data.slice(1),status};
  };
  expect(read().rows[0].used_pct).toBeNull();
  read();
  await Bun.sleep(1);
  const result=read();
  expect(result.rows[0]).toMatchObject({kind:"budget",used_pct:20,usable_pct:24,stale:false});
  expect(result.rows[1]).toMatchObject({kind:"window",used_pct:60,stale:false});
  expect(calls).toBe(1);
  clock+=HOUR;
  read();
  await Bun.sleep(1);
  expect(read().rows[0]).toMatchObject({used_pct:20,error:"Signed out",stale:true});
  expect(calls).toBe(2);
});

test("email labels require owner-only settings and a separate same-origin tailnet request",async()=>{
  const host="private.example.invalid",login="owner",email="sample@example.invalid";
  const settings={"9":{email,profile:"private",source:"profile"},"invalid":{email}};
  const root=mkdtempSync(join(tmpdir(),"usage-test-")),dir=join(root,"private"),file=join(dir,"labels.json");
  privateDir(dir);
  try {
    writeFileSync(file,JSON.stringify(settings),{mode:0o600});
    expect(labels(identitySettings(file))).toEqual({"9":{email,profile:true}});
    if (process.platform!=="win32") {
      chmodSync(file,0o644);
      expect(()=>identitySettings(file)).toThrow();
    }
    expect(()=>identitySettings(dir)).toThrow();
  } finally {unlinkSync(file);rmdirSync(dir);rmdirSync(root);}
  const run=handler({host,login},async()=>({rows:[]}),labels(settings));
  const request=(path,headers={})=>run(new Request("http://"+host+"/ai-pace/usage/"+path,
    {headers:{Host:host,"X-Usage":"local","Tailscale-User-Login":login,"Sec-Fetch-Site":"same-origin",...headers}}));
  const res = await request("labels.json");
  expect(res.headers.get("Cache-Control")).toContain("private, no-store");
  expect(await res.json()).toEqual({"9":{email,profile:true}});
  expect(await (await request("usage.json")).text()).not.toContain(email);
  expect(await (await request("")).text()).not.toContain(email);
  for (const bad of [{"Tailscale-User-Login":"another"},{"X-Usage":""},{"Sec-Fetch-Site":"cross-site"},
    {"Sec-Fetch-Site":""},{Origin:"https://wrong.invalid"},{Host:"127.0.0.1:56045","Tailscale-User-Login":""}]) {
    expect((await request("labels.json",bad)).status).toBe(403);
  }
  const loopback=await run(new Request("http://127.0.0.1:56045/labels.json",
    {headers:{Host:"127.0.0.1:56045","Sec-Fetch-Site":"same-origin","X-Usage":"local"}}));
  expect(loopback.status).toBe(403);
});
