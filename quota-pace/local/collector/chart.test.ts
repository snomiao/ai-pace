import {test,expect} from "bun:test";
import {usageSamples} from "./pace";
test("pace chart bounds history and excludes other windows and the separately plotted latest read",()=>{
  const points=Array.from({length:200},(_,at)=>({at,used:at/2,resets:1000000}));
  points.push({at:18,used:99,resets:2000000});
  const samples=usageSamples(points,1000000,5,199);
  expect(samples.length).toBe(96);
  expect(samples[0]).toEqual([5,2.5]);
  expect(samples.at(-1)).toEqual([198,99]);
  expect(samples).not.toContainEqual([18,99]);
});
import {evaluate} from "./pace";
import {projector} from "../reader.js";
test("five-hour limits retain measured samples through the dashboard projection",()=>{
  const h=3600000, now=11*h;
  const row=evaluate({id:"short",account:"1",limit:"5h",product:"ChatGPT",kind:"window",window_hours:5,
    used_pct:25,resets_at:new Date(15*h).toISOString()},
    {now,read_at:new Date(now).toISOString(),points:[
      {at:9*h,used:80,resets:10*h},{at:10.5*h,used:15,resets:15*h},{at:11*h,used:25,resets:15*h}
    ]});
  const snapshot=projector()([row],{sources:[],finished:[]},now);
  expect(snapshot.rows[0]).toMatchObject({samples:[[10.5*h,15]],previous:[[9*h,80]],used:25,hours:5});
});
test("only the adjacent completed window supplies muted readings",()=>{
  const h=3600000, now=11*h;
  const row=evaluate({id:"test",account:"test",limit:"5h",product:"ChatGPT",kind:"budget",window_hours:5,
    used_pct:15,resets_at:new Date(15*h).toISOString()},
    {now,read_at:new Date(now).toISOString(),points:[
      {at:4*h,used:60,resets:5*h},{at:9*h,used:88,resets:10*h},{at:10.5*h,used:7,resets:15*h}
    ]});
  expect(row.previous_samples).toEqual([[9*h,88]]);
  expect(row.usage_samples).toEqual([[10.5*h,7]]);
});
