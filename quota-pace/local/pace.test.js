import { test, expect } from "bun:test";
import { HOUR, MAX_AGE, balanceValue, budgets, columnPage, compareValues, evaluate, expectedEnd, fiveHourFor, inventory, paceSegments, paceTrace, providerFilter, resetTitle, unreliable } from "./pace.js";

const now = Date.parse("2030-04-11T12:00Z");
const at = hours => now + hours * HOUR;
test("paging preserves complete columns and reverses the last short page",()=>{
  const widths=[55,176,138,142,57,56];
  expect(columnPage(widths,236,0,1)).toBe(231);
  expect(columnPage(widths,236,231,1)).toBe(369);
  expect(columnPage(widths,236,369,1)).toBe(388);
  expect(columnPage(widths,236,388,-1)).toBe(369);
  expect(columnPage(widths,236,231,-1)).toBe(0);
  expect(columnPage([330,100],200,0,1)).toBe(200);
  expect(columnPage(widths,700,0,1)).toBe(0);
});
test("formatted balances sort by number with unknowns last",()=>{
  const balances = ["2,300 credits",null,"$0.10","Unlimited","¥125","$0.05","10 credits"];
  expect(balances.sort((a,b)=>compareValues(balanceValue(a),balanceValue(b),true)))
    .toEqual(["Unlimited","2,300 credits","¥125","10 credits","$0.10","$0.05",null]);
  expect(balanceValue("None")).toBeNull();
});
test("sortable columns use numeric order, natural labels and put unknowns last in either direction", () => {
  const values = [10, 2, null, 0, 100];
  expect([...values].sort(compareValues)).toEqual([0, 2, 10, 100, null]);
  expect(values.sort((a,b) => compareValues(a,b,true))).toEqual([100, 10, 2, 0, null]);
  expect(compareValues("Example 2","Example 11")).toBeLessThan(0);
  expect(compareValues(at(1),at(-1))).toBeGreaterThan(0);
  expect(compareValues(null,null)).toBe(0);
});
const week = { kind: "budget", used: 30, hours: 168, reset: at(84), read: now };
const see = (values = {}, t = now) => evaluate({ ...week, ...values }, t);

test("table pace spans now to the effective reset and keeps observed windows separate",()=>{
  const r=evaluate({...week,product:"ChatGPT",previous:[[at(-150),90]],samples:[[at(-70),12]],
    recent:2},now,{by:at(12),manual:true});
  const band=paceSegments(r,now);
  expect(band.previous).toEqual([[0,90]]);
  expect(band.history).toHaveLength(2);
  expect(band.history.at(-1)).toEqual([1,30]);
  expect(band.account[0]).toEqual([0,50]);
  expect(band.target).toEqual([[0,87.5],[1,100]]);
  expect(band.later).toEqual([[0,band.account[1][1]],[1,100]]);
  expect(band.projection).toEqual([[0,30],[1,54]]);
});

test("table pace stops forecasts at the cap, hides stale projections and skips missing windows",()=>{
  expect(paceSegments(see({used:75}),now).projection).toEqual([[0,75],[1/3,100],[1,100]]);
  expect(paceSegments(see({stale:true}),now).projection).toEqual([]);
  expect(paceSegments(see(),now).later).toEqual([]);
  expect(paceSegments(see({reset:null}),now)).toBeNull();
  expect(paceSegments(see({used:null}),now)).toBeNull();
});

test("the outlook and projection agree when recent speed differs from the window average",()=>{
  const r=see({used:5,recent:0,reset:at(12)});
  expect(r.projected).not.toBe(95);
  expect(expectedEnd(r,now)).toMatchObject({recent:true,left:95});
  expect(paceSegments(r,now).projection.at(-1)).toEqual([1,5]);
  const fast=see({used:80,recent:2});
  expect(expectedEnd(fast,now)).toMatchObject({recent:true,end:at(10)});
  expect(paceSegments(fast,now).projection[1]).toEqual([10/84,100]);
  expect(expectedEnd(see({recent:0}),now)).toMatchObject({recent:false,left:40});
});

test("the five-hour series belongs only to its subscription and keeps its own clock",()=>{
  const id={product:"ChatGPT",account:"ChatGPT · 1"};
  const budget=evaluate({...week,...id},now,{by:at(28)});
  const five=see({...id,kind:"window",hours:5,reset:at(4),used:35,
    samples:[[at(-6),95],[at(-.5),15],[now,35]]});
  const other=[{...five,product:"Gemini"},{...five,account:"ChatGPT · 2"},
    {...five,kind:"part"},{...five,hours:24},{...five,amount:{unit:"$"}}];
  expect(fiveHourFor(budget,[...other,five])).toBe(five);
  expect(fiveHourFor({...budget,amount:{unit:"$"}},[five])).toBeUndefined();
  expect(fiveHourFor(budget,other)).toBeUndefined();
  expect(paceTrace(budget)).toEqual([[.5,30]]);
  expect(paceTrace(five)).toEqual([[.1,15],[.2,35]]);
  expect(paceTrace(see({...five,reset:at(-1)}))).toEqual([]);
  expect(paceTrace(see({...five,used:0,reset:at(5.001)}))).toEqual([[0,0]]);
  expect(budgets([five,budget])).toEqual([budget]);
});

test("title follows the nearest filtered reset, rolls over and contains no account information",()=>{
  const short = see({product:"Claude",account:"Private label",kind:"window",reset:now+1001});
  const budget = see({product:"ChatGPT",reset:at(25)});
  const rows = [budget,short];
  expect(resetTitle(rows,now)).toBe("00:00:02 · Window reset · ai-pace");
  expect(resetTitle(rows,now+1000)).toBe("00:00:01 · Window reset · ai-pace");
  expect(resetTitle(rows,now+1001)).toBe("1d 00:59:59 · Budget reset · ai-pace");
  expect(resetTitle(rows.filter(providerFilter(rows,"ChatGPT")),now)).toBe("1d 01:00:00 · Budget reset · ai-pace");
  expect(resetTitle(rows,now+MAX_AGE+1)).toBe("Usage · ai-pace");
});

test("title labels an earlier plan and ignores gifts, balances, errors and stale readings",()=>{
  const excluded = [
    {product:"Claude API"}, {product:"Ant MaaS"}, {kind:"balance"}, {kind:"none"},
    {stale:true}, {error:"Read failed"}, {ended:true}, {kind:"part"}, {reset:null}
  ].map(values=>see({reset:at(1),...values}));
  expect(resetTitle(excluded,now)).toBe("Usage · ai-pace");
  const input = {...week,product:"ChatGPT"};
  const plan = {by:at(2)};
  expect(resetTitle([...excluded,evaluate(input,now,plan)],now)).toBe("02:00:00 · Planned reset · ai-pace");
  expect(resetTitle([evaluate({...input,reset:at(1)},now,plan)],now)).toBe("01:00:00 · Budget reset · ai-pace");
});

test("just opened and first-use limits have no premature forecast", () => {
  expect(see({ used: 0, reset: at(168) })).toMatchObject({ even: 0, state: "level", projected: null });
  expect(see({ used: 2, hours: 5, reset: at(4.9), recent: 5 })).toMatchObject({
    projected: null, recentLeft: null, runsOut: null });
  expect(see({ used: 0, reset: null })).toMatchObject({ state: "waiting", even: null, required: null });
});

test("until a point behind counts as level, five ahead is on target", () => {
  expect(see({ used: 49 }).state).toBe("level");
  expect(see({ used: 48.9 }).state).toBe("behind");
  expect(see({ used: 54.9 }).state).toBe("level");
  expect(see({ used: 55 }).state).toBe("ahead");
  expect(see()).toMatchObject({ delta: -20, even: 50, aim: 25, projected: 40, left: 70 });
});

test("average and recent forecasts are distinct and anchored to the observation", () => {
  const a = see({ used: 80, recent: 2 });
  const b = see({ used: 80, recent: 2 }, at(3));
  expect(a).toMatchObject({ runsOut: at(21), projected: 0, recentOut: at(10), recentLeft: 0 });
  expect(b.even).toBeGreaterThan(a.even);
  expect(b.runsOut).toBe(a.runsOut);
  expect(b.recentOut).toBe(a.recentOut);
  expect(unreliable(b)).toBe(true);
  expect(see({ recent: 0 }).recentLeft).toBe(70);
  expect(see({ recent: null }).recentLeft).toBeNull();
});

test("approaching reset the target stops at 100 and empty limits have no work left", () => {
  expect(see({ used: 96, reset: at(.5) })).toMatchObject({ required: 8, target: 100, aim: 4 });
  expect(see({ used: 100 })).toMatchObject({ state: "spent", usable: 0, required: 0, aim: 0, runsOut: null });
});

test("the shorter limit caps what can actually be used before the reset", () => {
  expect(see({ used: 50, capacity: 5, reset: at(100), recent: 3 })).toMatchObject({
    projected: 45, recentLeft: 45, blocked: 45, required: .05, runsOut: null, recentOut: null });
  expect(see({ capacity: 12, reset: at(12) })).toMatchObject({ usable: 12, aim: 12, required: 1 });
  expect(see({ capacity: 0 })).toMatchObject({ state: "capped", left: 70, usable: 0, required: 0 });
});

test("a passed reset drops every obsolete figure even offline", () => {
  expect(see({ balance: "$20", amount: { used: 5 }, recent: 4 }, at(84))).toMatchObject({
    ended: true, reset: null, used: null, usable: null, left: null, even: null, state: "unknown",
    amount: null, balance: null, required: null, recent: null, projected: null });
});

test("incomplete observations retain only what is known", () => {
  expect(see({ used: null })).toMatchObject({ state: "unknown", left: null, usable: null, aim: null, even: null });
  expect(see({ reset: null })).toMatchObject({ left: 70, even: null, projected: null });
  expect(see({ hours: null })).toMatchObject({ left: 70, even: null, projected: null });
  expect(see({ read: null })).toMatchObject({ stale: true, projected: null });
});

test("unrelated caps and balances never compete with expiring budgets", () => {
  const a = see({ reset: at(20) }), b = see({ reset: at(10) }), c = see({ reset: at(10), capacity: 3 });
  const failed = see({ error: "Read failed", reset: at(1) });
  const current = see({ used: 75 });
  expect(budgets([a, failed, c, current, b, ...["window","part","balance","none"].map(kind => see({ kind }))]))
    .toEqual([b, c, a, current, failed]);
});

test("only valid, unexpired cards appear, nearest expiry first", () => {
  const rows = [see({ cards: [{ count: 2 }, { count: 0 }, { count: 1, expires: now }] }),
    see({ cards: [{ count: 1, expires: at(2) }] })];
  expect(inventory(rows).map(c => c.count)).toEqual([1,2]);
});

test("a tool filter follows its shared account into balances and history, without another copy", () => {
  const rows = [
    { account: "A", product: "ChatGPT", tools: ["Codex CLI"] },
    { account: "A", product: "ChatGPT", kind: "balance" },
    { account: "B", product: "ChatGPT" },
    { account: "Codex CLI", product: "Codex CLI" }
  ];
  const filter = providerFilter(rows, "Codex CLI");
  expect(rows.filter(filter)).toEqual([rows[0],rows[1],rows[3]]);
  expect(filter({ account: "A", left: 4 })).toBe(true);
  expect(rows.filter(providerFilter(rows, ""))).toEqual(rows);
});
