import { expect, test } from "bun:test";
import { paceReport } from "./report.js";
import { HOUR } from "./pace.js";
import { handler } from "./server.js";

const now = Date.UTC(2026, 2, 1);
const budget = { product:"ChatGPT", account:"ChatGPT · 1", kind:"budget", label:"Weekly budget",
  reset:now+84*HOUR, hours:168, read:now, used:36, samples:["private"], note:"private" };
const short = { ...budget, kind:"window", hours:5, used:72, reset:now+HOUR };

test("the command uses the earlier reset for the budget and keeps its own 5h window", () => {
  const expectedReset = now+28*HOUR;
  const report = paceReport({ rows:[budget,{...short,account:"ChatGPT · 2",used:1},short],
    expectedReset, sources:["private"] }, now);
  expect(report.budgets).toHaveLength(1);
  expect(report.budgets[0]).toMatchObject({ used:36, even:75, delta:-39, deadline:"expected",
    due:expectedReset, reset:budget.reset, fiveHour:{used:72, even:80, due:short.reset, deadline:"provider"} });
  expect(JSON.stringify(report)).not.toContain("private");
});

test("stale, offline and expired observations stay out of forecasts", () => {
  for (const [row,offline,state] of [[{read:now-HOUR},false,"stale"],[{},true,"stale"],
    [{reset:now},false,"ended"],[{error:"private"},false,"error"]]) {
    const [item] = paceReport({ rows:[{...budget,...row}], offline }, now).budgets;
    expect(item).toMatchObject({ state, reliable:false, forecast:{status:"Unavailable"}, fiveHour:null });
    expect(JSON.stringify(item)).not.toContain("private");
    if (state === "ended") expect(item.used).toBeNull();
  }
});

test("the CLI report is read-only and direct loopback only", async () => {
  const local = "127.0.0.1:56045", owner = {host:"test.example.invalid",login:"owner"};
  let calls = 0;
  const run = handler(owner,async () => { calls++; return {rows:[budget]}; });
  const get = (headers={}, path="/pace.json", method="GET") => run(new Request("http://"+local+path,
    {method,headers:{Host:local,"X-Usage":"local",...headers}}));
  for (const headers of [{"X-Usage":""},{"Sec-Fetch-Site":"cross-site"},{Origin:"http://other.invalid"},
    {"X-Forwarded-For":"192.0.2.1"},{Forwarded:"for=unknown"},{Host:owner.host,"Tailscale-User-Login":owner.login}])
    expect((await get(headers)).status).toBe(403);
  expect((await get({},"/ai-pace/usage/pace.json")).status).toBe(403);
  expect((await get({},"/pace.json","POST")).status).toBe(403);
  expect(calls).toBe(0);
  const res = await get();
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect((await res.json()).budgets).toHaveLength(1);
  expect(calls).toBe(1);
});
