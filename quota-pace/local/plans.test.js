import { expect, test } from "bun:test";
import { activePlan, countdown, earliestPlan, evaluate, HOUR, resetTimes,
  expectedEnd, paceTrace, parseResetInput, resetInput, targetFraction } from "./pace.js";
import { deadline, planFromSnapshot, planFromFeed, planReader } from "./plans.js";

const published = Date.parse("2030-02-08T03:00:00Z"); // Feb 7 in California
const now = published + HOUR;
const by = Date.parse("2030-02-09T00:00:00Z");
const text = "Reset tomorrow by 4pm PST";
const post = (message, type = "planned", time = published) => {
  const id = String(time) + "00001";
  return "<item><guid>x:" + id + "</guid><link>https://x.com/thsottiaux/status/" + id +
    "</link><title>[" + type + "] Reset</title><description>" + message + "</description><pubDate>" +
    new Date(time).toUTCString() + "</pubDate></item>";
};
const feed = items => new Response("<rss><channel>" + items + "</channel></rss>");

test("deadline uses the announced calendar date and explicit zone", () => {
  expect(deadline(text,published)).toBe(by);
  expect(deadline("Reset today at 12:30 pm JST",published)).toBe(published + HOUR/2);
  expect(deadline("Reset tomorrow at 12am PDT",published)).toBe(published + 4*HOUR);
  for (const invalid of ["Reset today at 2am UTC","Reset tomorrow","Reset at 3pm UTC",
    "Reset today 4pm tomorrow 4pm PST","Maybe "+text,"Plus "+text,"Reset cards tomorrow 4pm PST"]) {
    expect(deadline(invalid,published)).toBeNull();
  }
});

test("plans come only from allowlisted public posts and disappear on completion or expiry",async()=>{
  const live = post(text);
  expect(await planFromFeed(feed(live),now)).toMatchObject({ by,published });
  expect(await planFromFeed(feed(live),by)).toBeNull();
  expect(await planFromFeed(feed(post("Reset tomorrow")),now)).toMatchObject({ by:null,published });
  expect(await planFromFeed(feed(live + post("Done","completed",now)),now)).toBeNull();
  expect(await planFromFeed(feed(post(text,"hint")),now)).toBeNull();
  expect(await planFromFeed(feed(post("Reset card tomorrow by 4pm PST")),now)).toBeNull();
  expect(await planFromFeed(feed(live + post("Card","credit",now)),now)).toMatchObject({by});
  await expect(planFromFeed(feed(live.replace("x.com","example.invalid")),now)).rejects.toThrow();
});

test("announcement refresh is cached, independent of private requests and fails closed",async()=>{
  let clock=now;
  const reads=[];
  const plans=planReader(async(url,options)=>{
    reads.push([url,options.headers,options.redirect]);
    if (reads.length !== 2) throw Error("unavailable");
    return feed(post(text));
  },()=>clock);
  expect(plans()).toEqual({unknown:true});
  plans();
  await Bun.sleep(5);
  expect(reads).toEqual([["https://tibo.watch/api/signals",undefined,"error"],["https://tibo.watch/feed.xml",undefined,"error"]]);
  expect(plans().plan.by).toBe(by);
  expect(activePlan(plans(),now+HOUR)).toBeNull();
  expect(activePlan(plans(),by)).toBeNull();
  clock+=HOUR;
  plans();
  await Bun.sleep(1);
  expect(plans()).toEqual({unknown:true});
});

const base={ kind:"budget", product:"ChatGPT", reset:now+84*HOUR, hours:168, used:40,read:now,recent:1 };
test("a manual target changes all deadline math without moving the measurements",()=>{
  const target=now+12*HOUR;
  const plan=earliestPlan({by:now+36*HOUR},target,now);
  for (const product of ["ChatGPT","Codex CLI"]) {
    const r=evaluate({...base,product},now,plan);
    expect(r).toMatchObject({due:target,manual:true,planned:true,start:now-84*HOUR,reset:base.reset,
      even:87.5,used:40,left:60,usable:60,delta:-47.5,required:5,recentLeft:48,state:"behind"});
    expect(expectedEnd(r,now)).toMatchObject({basis:"Last 2h",left:48,status:"Unused"});
    expect(paceTrace(r)).toEqual([[.5,40]]);
    expect(targetFraction(r)).toBeCloseTo(96/168);
  }
  expect(earliestPlan({by:now+HOUR},target,now)).toEqual({by:now+HOUR});
  expect(earliestPlan(null,target,target)).toBeNull();
  expect(evaluate({...base,reset:now+HOUR},now,plan).due).toBe(now+HOUR);
  expect(evaluate({...base,kind:"window"},now,plan).due).toBe(base.reset);
  expect(evaluate({...base,product:"Antigravity CLI"},now,plan).due).toBe(base.reset);
});

test("the manual date is entered in the selected clock and rejects nonexistent dates",()=>{
  const t=Date.parse("2026-12-31T00:00Z");
  expect(parseResetInput("2026-12-31T09:00","JST")).toBe(t);
  expect(parseResetInput("2026-12-31T00:00","UTC")).toBe(t);
  for(const zone of ["JST","UTC","local"]) expect(parseResetInput(resetInput(t,zone),zone)).toBe(t);
  expect(parseResetInput("2026-02-30T09:00","JST")).toBeNull();
  expect(parseResetInput("","UTC")).toBeNull();
});
test("every ChatGPT budget uses the earlier planning horizon without changing its provider data",()=>{
  const plan={published,by};
  for (const slot of ["0","1","2","4"]) {
    const r = evaluate({...base,slot},now,plan);
    expect(r).toMatchObject({planned:true,reset:base.reset,due:by,used:40,start:now-84*HOUR,required:3,recentLeft:40});
    expect(r.even).toBeCloseTo(100*84/104);
    expect(r.projected).toBeCloseTo(100-40*104/84);
  }
  for (const change of [{product:"Gemini"},{kind:"balance"},{kind:"window"},{kind:"part"},{amount:{limit:20}}]) {
    expect(evaluate({...base,...change},now,plan)).toMatchObject({due:base.reset,planBy:null,even:50});
  }
  expect(evaluate({...base,reset:now+HOUR},now,plan)).toMatchObject({due:now+HOUR,planBy:by,planned:false});
  expect(evaluate({...base,reset:null},now,plan)).toMatchObject({due:null,reset:null,planBy:by,even:null});
  expect(evaluate(base,by,plan)).toMatchObject({due:base.reset,reset:base.reset,used:40,planned:false});
});

test("reset clocks choose fresh periods separately from historical results and skip stale data",()=>{
  const early = evaluate({...base,reset:now+HOUR,stale:true},now);
  const planned = evaluate(base,now,{published,by});
  const short = evaluate({...base,kind:"window",hours:5,reset:now+2*HOUR},now);
  const rows = [early,evaluate(base,now),planned,short];
  const last = {reset:now-HOUR};
  expect(resetTimes(rows,[{reset:now-2*HOUR},{reset:by},last],now)).toEqual({budget:planned,short,last});
  expect(resetTimes(rows,[],by).short).toBeUndefined();
  expect(resetTimes([],[],now).last).toBeUndefined();
  expect(countdown(25*HOUR+62000)).toBe("1d 01:01:02");
  expect(countdown(1)).toBe("00:00:01");
  expect(countdown(-1)).toBe("00:00:00");
});

test("a resolved Plus delay precedes an unqualified next-day forecast", async()=>{
  const id="2136995950824673692";
  const event={id:"x:"+id,originalUrl:"https://x.com/thsottiaux/status/"+id,
    publishedAt:"2026-12-27T01:21:52Z",stage:"planned",textType:"relayed-quote",
    quote:"Plus reset got a bit stuck, but done now. Tomorrow there is another one to celebrate the holidays. Lands by 4pm PST."};
  const time=Date.parse(event.publishedAt)+60000;
  const parse=(changes={})=>planFromSnapshot(Response.json({schemaVersion:2,
    snapshotAt:new Date(time).toISOString(),events:[{...event,...changes}]}),time);
  expect((await parse()).by).toBe(Date.parse("2026-12-28T09:00:00+09:00"));
  expect((await parse({quote:event.quote+" Plus only."})).by).toBeNull();
  expect(await parse({stage:"completed"})).toBeNull();
  expect(await parse({originalUrl:"https://example.invalid"})).toBeNull();
});
