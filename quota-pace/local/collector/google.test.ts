import { expect, test } from "bun:test";
import { WEB } from "./read.ts";
import { projector } from "../reader.js";
import { paceReport } from "../report.js";

test("Google One checks the signed-in account and records zero separately from missing credit",async()=>{
  const email="reader@example.invalid";
  function tab(user:string, balance:string) {
    const document={
      querySelectorAll:()=>[{getAttribute:()=> "Google Account: Example ("+user+")"}],
      body:{innerText:"AI credits activity\nAI credits\n"+balance+"\nTransactions\n2026"}
    };
    return {open:async()=>{},job:async()=>{},evaluate:async(fn:string)=>
      Function("document","setTimeout","return ("+fn+")()")(document,(done:Function)=>done())};
  }
  for (const [input,amount] of [["0","0 credits"],["1,234","1234 credits"]]) {
    const [row]=await WEB.google(tab(email,input),"8",email);
    const now=Date.now();
    const view=projector()([{...row,read_at:new Date(now).toISOString()}],{},now);
    const report=paceReport(view,now);
    expect(report.budgets).toEqual([]);
    expect(report.credits[0]).toMatchObject({account:"Google One · 8",balance:amount,reliable:true});
    expect(JSON.stringify(row)).not.toContain(email);
    expect(JSON.stringify(report)).not.toContain(email);
  }
  await expect(WEB.google(tab("other@example.invalid","23"),"8",email)).rejects.toThrow("Account mismatch");
  await expect(WEB.google(tab(email,"Unknown"),"8",email)).rejects.toThrow("Billing unavailable");
});
