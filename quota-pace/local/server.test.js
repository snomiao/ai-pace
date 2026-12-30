import { expect, test } from "bun:test";
import { clean, combineSnapshots, handler } from "./server.js";

test("a staged handover shares a cached snapshot but rejects overlapping queues and nested readers", async () => {
  const given = name => ({data:[{id:name}],status:{polling:true,sources:[{name}],finished:[]}});
  const local = () => given("chatgpt-4");
  let calls = 0, now = 0;
  const read = combineSnapshots(local,async()=>{calls++; return given("gemini-1");},()=>now);
  const [a,b] = await Promise.all([read(),read()]);
  expect(a.data.map(r=>r.id)).toEqual(["gemini-1","chatgpt-4"]);
  expect(a.status.sources).toHaveLength(2);
  expect(b).toEqual(a);
  await read();
  expect(calls).toBe(1);
  now+=16000;
  await read();
  expect(calls).toBe(2);
  await expect(combineSnapshots(local,async()=>local())()).rejects.toThrow("Overlapping");
  await expect(combineSnapshots(local,async()=>a)()).rejects.toThrow("Unavailable");
});

test("a feed-only reader serves only its raw loopback feed",async()=>{
  const run = handler(null,async()=>{throw Error("unexpected")},{},async()=>({data:[],status:{}}),true);
  for (const path of ["/","/usage.js","/usage.json","/ai-pace/usage/","/labels.json","/data.json","/status.json"]) {
    const res = await run(new Request("http://127.0.0.1:56045"+path,{headers:{Host:"127.0.0.1:56045","X-Usage":"local"}}));
    expect(res.status).toBe(["/data.json","/status.json"].includes(path)?200:404);
  }
});
test("local response drops identifiers, credentials, provider errors and expired estimates", () => {
  const meter={label:"private",key:"private",used_pct:14,window_hours:168,metadata:{credits:{balance:2,other:"private"},plan_type:"private"}};
  const result=clean({pools:[{pool:"codex",count:2,meters:[meter,{...meter,metadata:{window_reset_elapsed:true}}]}],errors:["private"]});
  expect(result.accounts[0].credits).toBe(2);
  expect(result.accounts[0].windows[0].used).toBe(14);
  expect(result.accounts[1].windows).toEqual([]);
  expect(JSON.stringify(result)).not.toContain("private");
});

test("Serve checks the owner's identity before reading private usage", async () => {
  const host="private.example.invalid";
  const login="owner";
  let reads=0;
  const handle=handler({host,login},async()=>({accounts:[],reads:++reads}));
  const request=(path,headers={})=>new Request("http://"+host+path,{headers:{Host:host,"X-Usage":"local","X-Forwarded-For":"192.0.2.10",...headers}});
  for (const value of [undefined,"another-user"]) {
    const identity=value?{"Tailscale-User-Login":value}:{};
    for (const path of ["/","/usage.json","/ai-pace/usage/usage.json"]) {
      expect((await handle(request(path,identity))).status).toBe(403);
    }
  }
  const correct={"Tailscale-User-Login":login,Origin:"https://"+host};
  for(const bad of [{Host:"127.0.0.1:56045"},{Origin:"https://other.invalid"},{"Sec-Fetch-Site":"cross-site"},{"X-Usage":""}]) {
    expect((await handle(request("/usage.json",{...correct,...bad}))).status).toBe(403);
  }
  expect((await handler()(request("/usage.json",correct))).status).toBe(403);
  expect(reads).toBe(0);
  for(const base of ["/","/ai-pace/usage/"]) {
    const page=await handle(request(base,correct));
    expect(page.status).toBe(200);
    const html=await page.text();
    expect(html).toContain('src="/ai-pace/usage/usage.js"');
    for (const [,asset] of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      expect((await handle(request(asset,correct))).status).toBe(200);
    }
    const response=await handle(request(base+"usage.json",correct));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
  }
  expect(reads).toBe(2);
});

test("loopback remains accessible without Tailscale and rejects forwarded requests", async () => {
  const handle=handler(null,async()=>({accounts:[]}));
  const local=(extra={})=>new Request("http://127.0.0.1:56045/usage.json",{headers:{Host:"127.0.0.1:56045","X-Usage":"local",...extra}});
  expect((await handle(local())).status).toBe(200);
  expect((await handle(local({"X-Forwarded-For":"192.0.2.10"}))).status).toBe(403);
  expect((await handle(local({"Sec-Fetch-Site":"cross-site"}))).status).toBe(403);
});

test("only front-end modules are served and every response is private", async () => {
  const run = handler(null, async () => { throw Error("sensitive error"); });
  const request = (path, method = "GET") => run(new Request("http://127.0.0.1:56045/ai-pace/usage/" + path,
    { method, headers: { Host: "127.0.0.1:56045", "X-Usage": "local" } }));
  for (const path of ["", "usage.js", "usage.css", "pace.js"]) {
    const res = await request(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("private, no-store");
    expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  }
  for (const path of ["accounts.toml", "reader.js", "server.js", "data.json", "status.json"]) {
    expect((await request(path)).status).toBe(404);
  }
  for (const method of ["POST", "PUT", "DELETE"]) expect((await request("usage.json", method)).status).toBe(403);
  const failed = await request("usage.json");
  expect(failed.status).toBe(503);
  expect(await failed.text()).toBe("");
});
