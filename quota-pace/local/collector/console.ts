import type { Reading } from "./pace.ts";
import type { Tab } from "./read.ts";

export const API_ONLY = "For the API or Agent SDK only. Unavailable in Claude Code.";
const dollars = (cents: number) => "$" + (cents / 100).toFixed(2);
const cents = (x: unknown): x is number => Number.isSafeInteger(x) && Number(x) >= 0;

// Keep the organization and session inside the signed-in page. Only the
// explicitly selected billing figures and dates can reach the local process.
export async function consoleCredits(tab: Tab, account: string, now = Date.now()): Promise<Reading[]> {
  await tab.open();
  const info = await tab.job(
    'const get = async path => {' +
    ' const res = await fetch(path, {redirect:"error", headers:{accept:"application/json"}});' +
    ' if (!res.ok) throw Error("status "+res.status); return res.json(); };' +
    'const orgs = (await get("/api/organizations")).filter(o=>o.capabilities?.includes("api"));' +
    'if (orgs.length!==1 || !orgs[0].uuid) return {unavailable:true};' +
    'const data = await get("/api/organizations/"+encodeURIComponent(orgs[0].uuid)+"/prepaid/credits");' +
    'return {paid:data.amount_without_scoped_credits, grants:data.promo_tranches?.map(g=>({' +
    ' limit:g.granted_amount_minor_units, left:g.remaining_amount_minor_units,' +
    ' start:g.granted_at, end:g.shown_expires_at || g.expires_at }))};', 25000);
  if (/status (401|403)/.test(info?.error)) throw Error("Signed out");
  if (!Array.isArray(info?.grants)) throw Error("Billing unavailable");
  const base = {product:"Claude API", account, used_by:["Claude API","Agent SDK"], note:API_ONLY};
  const readings: Reading[] = [];
  const seen = new Map<number,number>();
  for (const grant of info.grants) {
    const {limit,left} = grant;
    const start = Date.parse(grant.start), end = Date.parse(grant.end);
    if (!cents(limit) || !limit || !cents(left) || left > limit || !(end > start)) throw Error("Invalid grant");
    if (end <= now || start > now) continue;
    const serial = seen.get(start) ?? 0;
    seen.set(start,serial + 1);
    readings.push({...base,id:"console-"+account+"-gift-"+start+"-"+serial,
      kind:"budget",limit:"API gift credit",used_pct:100*(limit-left)/limit,window_hours:(end-start)/3600000,
      resets_at:new Date(end).toISOString(),left:dollars(left),
      amount:{unit:"$", limit:limit/100,used:(limit-left)/100, usable:left/100}});
  }
  if (cents(info.paid)) readings.push({...base,id:"console-"+account+"-prepaid",kind:"balance",
    limit:"Prepaid API credit",used_pct:null,window_hours:null,resets_at:null,left:dollars(info.paid)});
  if (!readings.length) readings.push({...base,id:"console-"+account+"-none",limit:"No active gift",
    kind:"none",used_pct:null,window_hours:null,resets_at:null});
  return readings;
}
