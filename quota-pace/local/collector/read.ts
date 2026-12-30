import { reach, type Card, type Reading } from "./pace.ts";
import { HOME } from "./config.ts";
import { clientEnv as freshEnv } from "./private.ts";
import { consoleCredits } from "./console.ts";
import { cliCommand } from "./ssh.ts";

export type Tab = {
  open(): Promise<void>;
  evaluate(fn: string): Promise<any>;
  job(js: string, ms?: number): Promise<any>;
};
/** An error whose text is meant for the page. */
export class Told extends Error {}

const round = (x: number, d = 1) => Math.round(x * 10 ** d) / 10 ** d;
const iso = (seconds: number) => new Date(Math.round(seconds) * 1000).toISOString();
const money = (x: number) => `$${x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const jst = (t: string) => new Date(t).toLocaleString("zh-TW", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
/** Same card, same expiry: one entry with a count. */
function stack(cards: Card[]): Card[] {
  const out: Card[] = [];
  for (const c of cards) {
    const same = out.find((x) => x.name === c.name && x.expires_at === c.expires_at);
    if (same) same.count += c.count;
    else out.push({ ...c });
  }
  return out;
}
const notes = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join("；");
/** What a limit went to, largest first. */
function among(parts: { name: string; used: number }[]): string {
  const p = parts.filter((x) => x.used > 0).sort((a, b) => b.used - a.used).map(({ name, used }) => `${name} ${round(used)}%`);
  return p.length ? `其中${/^\w/.test(p[0]) ? " " : ""}${p.join("、")}` : "";
}
/** Ask again until fn has an answer. */
async function until<T>(fn: () => Promise<T | null>, ms: number): Promise<T | null> {
  for (const t = Date.now(); Date.now() - t < ms; await Bun.sleep(1500)) {
    const v = await fn();
    if (v) return v;
  }
  return null;
}
const HOUR = 3_600_000;
/** Not knowing is not the same as having none. */
const NO_CARDS = "這次沒讀到有沒有重置卡";

// ---------- claude.ai ----------
// A tiny page of the same site is enough: the app with its private lists is never loaded.
async function claude(tab: Tab, acc: string, login = claudeCodeLogin()): Promise<Reading[]> {
  await tab.open();
  const v = await tab.job(
    `const get = async (p) => { const r = await fetch(p, { headers: { accept: "application/json" } }); if (!r.ok) throw new Error("status " + r.status); return r.json(); };
    const org = (await get("/api/organizations")).find((o) => o.capabilities?.includes("chat")); if (!org) throw new Error("no chat plan");
    const base = "/api/organizations/" + org.uuid, u = await get(base + "/usage?cedar_ember=1&skip_spend=1"), x = await get(base + "/usage"), c = await get(base + "/prepaid/credits").catch(() => null);
    const who = ${JSON.stringify(login)}; let cli = false;
    if (who) { const mail = (await get("/api/account").catch(() => null))?.email_address; if (mail) { const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(mail.toLowerCase()))); cli = who === [...d].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16); } }
    return { tier: org.rate_limit_tier, cli, session: !!u.five_hour, five: u.five_hour && { used: u.five_hour.utilization_precise ?? u.five_hour.utilization, at: u.five_hour.resets_at },
      limits: (u.limits ?? []).map((l, i) => ({ group: l.group, kind: l.kind, used: l.percent_precise ?? l.percent, at: l.resets_at, model: l.scope?.model?.display_name ?? null, share: u.weekly_scoped_shares?.find((s) => s.limit_index === i)?.allowance_percent_of_weekly ?? null, took: u.weekly_scoped_shares?.find((s) => s.limit_index === i)?.used_percent_of_weekly ?? null })),
      parts: (u.seven_day_breakdown?.rows ?? []).filter((p) => p.percent_of_limit > 0).map((p) => ({ key: p.key, name: p.display_name, used: p.percent_of_limit })),
      week: u.seven_day && { used: u.seven_day.utilization_precise ?? u.seven_day.utilization, at: u.seven_day.resets_at },
      money: Object.entries(u).filter(([, m]) => m && typeof m === "object" && m.limit_dollars > 0).map(([key, m]) => ({ key, used: m.used_dollars ?? 0, limit: m.limit_dollars, at: m.resets_at, ends: m.ends_at ?? null, total: m.total_used_dollars ?? null, of: m.total_limit_dollars ?? null, day: m.daily_limit_dollars > 0 ? { limit: m.daily_limit_dollars, left: m.daily_remaining_dollars ?? m.daily_limit_dollars, at: m.daily_resets_at ?? null } : null })),
      grants: u.cedar_ember ? (u.cedar_ember.grants ?? []).filter((g) => g.resets_left > 0).map((g) => ({ left: g.resets_left, until: g.ends_at, clears: g.clears ?? [], paused: !!g.paused, back: !!g.gives_back_weekly })) : null,
      extra: x.extra_usage && { on: x.extra_usage.is_enabled, used: x.extra_usage.used_credits, limit: x.extra_usage.monthly_limit }, credits: c && { money: c.balance?.credits ? c.balance.credits.amount_minor / 10 ** c.balance.credits.exponent : c.amount === 0 ? 0 : null, raw: c.amount, next: c.next_expires_at ?? null } };`,
    25_000,
  );
  if (v?.error) throw new Told(/status (401|403)/.test(v.error) ? "沒有登入，或被網站擋下" : `網站沒有給出用量（${v.error}）`);
  const at = { account: acc, product: "Claude" };
  const max = /max_(\d+x)/.exec(v.tier ?? "")?.[1];
  const plan = max ? `Max ${max}` : v.tier === "default_claude_ai" ? "免費" : "";
  const who = { plan, used_by: ["claude.ai", ...(v.cli ? ["Claude Code"] : [])] };
  // a card is named after what it says it clears; the whole week, one model's cap, or something new
  const grants = ((v.grants ?? []) as any[]).filter((g) => !g.paused);
  const cards = grants.map((g) => {
    const clears = g.clears as string[];
    const of = clears.includes("seven_day") ? "week" : clears.includes("seven_day_overage_included") ? "fable" : "other";
    return { of, card: { name: { week: "每週重置卡", fable: "Fable 重置卡", other: "重置卡" }[of], count: g.left, expires_at: g.until } as Card };
  });
  const capped = (v.limits as any[]).some((l) => l.model === "Fable");
  const cardsOf = (...of: string[]) => stack(cards.filter((c) => of.includes(c.of)).map((c) => c.card));
  const split = among((v.parts as any[]).map((p) => ({ name: CLAUDE_PART[p.key] ?? p.name, used: p.used })));
  const out: Reading[] = [];
  const week = (v.limits as any[]).find((l) => l.kind === "weekly_all") ?? v.week;
  if (v.five) out.push({ ...at, ...who, id: `claude-${acc}-5h`, limit: "5 小時窗口", kind: "window", used_pct: v.five.used, window_hours: 5, resets_at: v.five.at });
  if (week) out.push({ ...at, ...who, id: `claude-${acc}-week`, limit: "每週額度", kind: "budget", used_pct: week.used, window_hours: 168, resets_at: week.at, cards: capped ? cardsOf("week", "other") : cardsOf("week", "other", "fable"), note: notes(split, !v.session && "目前沒有 5 小時上限", v.grants === null && NO_CARDS) });
  for (const l of (v.limits as any[]).filter((l) => l.kind === "weekly_scoped" && l.model))
    out.push({ ...at, ...who, id: `claude-${acc}-week-${l.model.toLowerCase().replace(/\W+/g, "-")}`, limit: `${l.model} 每週上限`, kind: "part", used_pct: l.used, window_hours: 168, resets_at: l.at, cards: l.model === "Fable" ? cardsOf("fable") : [],
      note: notes(`算在每週額度裡${l.share ? `，最多佔 ${l.share}%` : ""}，不是另外一份`, l.model === "Fable" && l.took > 0 && grants.some((g) => g.back) && `用重置卡也會還回它用掉的每週額度，現在約 ${round(l.took)} 點`) });
  for (const m of v.money as any[]) {
    const duet = m.key === "maple_sundial";
    const id = `claude-${acc}-${duet ? "duet" : m.key.replace(/_/g, "-")}`, name = duet ? "Duet 點數" : `贈送額度 ${m.key}`, who = { ...at, plan, used_by: ["claude.ai"] }, left = m.limit - m.used;
    // only so much a day: most of a week that is nearly over may be out of reach
    const day = m.day && { ...m.day, resetsAt: m.day.at ? Date.parse(m.day.at) : Date.now() + 24 * HOUR };
    const usable = day && m.at ? reach(left, Date.parse(m.at), { hours: 24, share: day.limit, left: day.left, resetsAt: day.resetsAt }) : left;
    out.push({ ...who, id, limit: duet ? `${name}（每週）` : name, kind: "budget", used_pct: (m.used / m.limit) * 100, usable_pct: (usable / m.limit) * 100, window_hours: duet ? 168 : null, resets_at: m.at, left: money(left), amount: { used: m.used, limit: m.limit, unit: "$", usable: round(usable, 2) },
      note: notes(day && `每 24 小時最多用 ${money(day.limit)}`, m.ends && `整個贈送到 ${jst(m.ends)} 結束`, m.of && `總額 ${money(m.of)}${m.total === null ? "" : `，已用 ${money(m.total)}`}`) });
    if (day) out.push({ ...who, id: `${id}-24h`, limit: `${name}（24 小時上限）`, kind: "window", used_pct: (1 - day.left / day.limit) * 100, window_hours: 24, resets_at: m.day.at, left: money(day.left), amount: { used: round(day.limit - day.left, 2), limit: day.limit, unit: "$" } });
  }
  if (!week && !v.five) out.push({ ...at, ...who, id: `claude-${acc}-week`, limit: "沒有公布上限", kind: "none", used_pct: null, window_hours: null, resets_at: null, note: "免費方案，網站沒有公布用量數字" });
  else if (v.credits) out.push({ ...at, plan, id: `claude-${acc}-credits`, limit: "使用點數", kind: "balance", used_pct: null, window_hours: null, resets_at: v.credits.next, left: v.credits.money === null ? `${v.credits.raw}（網站沒有寫單位）` : money(v.credits.money), note: v.extra?.on ? "超額用量：開啟" : "超額用量：關閉" });
  return out;
}
const CLAUDE_PART: Record<string, string> = { claude_code: "Claude Code", chat: "聊天", cowork: "Cowork", other: "其他" };
/** Compare a fingerprint of the collector's CLI login inside the page. */
function claudeCodeLogin(): string {
  try {
    const p = Bun.spawnSync(["claude", "auth", "status", "--json"], { cwd: HOME, env: freshEnv(), stdin: "ignore", stderr: "ignore", timeout: 15_000 });
    const mail = JSON.parse(p.stdout.toString()).email;
    return mail ? new Bun.CryptoHasher("sha256").update(String(mail).toLowerCase()).digest("hex").slice(0, 16) : "";
  } catch {
    return "";
  }
}

// ---------- chatgpt.com ----------
// Asked from its robots.txt, a page of a few lines, like claude.ai. The site wants the token of the signed-in session with the
// question: it is fetched inside that page, used there and never handed out.
const PLAN: Record<string, string> = { free: "免費", go: "Go", plus: "Plus", prolite: "Pro Lite", pro: "Pro", team: "Team", business: "Business", enterprise: "Enterprise" };
/** Names a window by its length; both the site and the command line tool give it. */
function windowName(hours: number): { key: string; limit: string; kind: Reading["kind"] } {
  if (hours <= 24) return { key: `${round(hours)}h`, limit: `${round(hours)} 小時窗口`, kind: "window" };
  if (Math.abs(hours - 168) < 12) return { key: "week", limit: "每週額度", kind: "budget" };
  return { key: `${Math.round(hours / 24)}d`, limit: `${Math.round(hours / 24)} 天額度`, kind: "budget" };
}
async function chatgpt(tab: Tab, acc: string, login?: string): Promise<Reading[]> {
  await tab.open();
  const expected = login ? new Bun.CryptoHasher("sha256").update(login.toLowerCase()).digest("hex") : "";
  const v: any = await tab.evaluate(`async () => {
    const session = await fetch("/api/auth/session").then((r) => r.json()).catch(() => null);
    const key = session?.accessToken; if (!key) return { out: true };
    const expected = ${JSON.stringify(expected)};
    if (expected) {
      const mail = String(session.user?.email ?? "").toLowerCase();
      if (!mail.includes("@")) return { mismatch: true };
      const name = ${!!login?.includes("@")} ? mail : mail.split("@")[0];
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(name)));
      if (expected !== [...hash].map(b => b.toString(16).padStart(2,"0")).join("")) return { mismatch: true };
    }
    const get = async (p) => { const r = await fetch("/backend-api/wham/" + p, { headers: { authorization: "Bearer " + key } }); return r.ok ? r.json() : { bad: r.status }; };
    const u = await get("usage"); if ("bad" in u) return u; const c = await get("rate-limit-reset-credits").catch(() => ({ bad: 0 })); const w = (x) => x && { used: x.used_percent, hours: x.limit_window_seconds / 3600, at: x.reset_at };
    return { plan: u.plan_type, limits: [["", u.rate_limit], ...(u.code_review_rate_limit ? [["Code review", u.code_review_rate_limit]] : []), ...(u.additional_rate_limits ?? []).map((a) => [a.limit_name ?? a.metered_feature ?? "?", a.rate_limit])].flatMap(([name, r]) => [r?.primary_window, r?.secondary_window].filter(Boolean).map((x) => ({ name, ...w(x) }))),
      credits: u.credits && { balance: u.credits.balance, unlimited: !!u.credits.unlimited }, count: u.rate_limit_reset_credits?.available_count ?? 0, cards: "bad" in c ? null : (c.credits ?? []).filter((x) => x.status === "available").map((x) => ({ title: x.title, until: x.expires_at })) }; }`);
  if (v?.mismatch) throw new Told("Account mismatch");
  if (v?.out || v?.bad === 401) throw new Told("沒有登入");
  if (!v || "bad" in v) throw new Told(`用量沒有讀到（狀態 ${v?.bad ?? "?"}）`);
  const at = { account: acc, product: "ChatGPT", plan: PLAN[v.plan] ?? v.plan ?? "", used_by: ["chatgpt.com"] };
  const cards = stack(
    v.cards
      ? v.cards.map((c: any) => ({ name: /full reset/i.test(c.title ?? "") ? "完整重置卡（每週＋5 小時）" : (c.title ?? "重置卡"), count: 1, expires_at: c.until ?? null }))
      : [{ name: "重置卡（沒讀到到期日）", count: v.count, expires_at: null }],
  );
  const rows: Reading[] = (v.limits as any[]).map((l) => {
    const w = windowName(l.hours);
    return { ...at, id: `chatgpt-${acc}-${l.name ? `${l.name.toLowerCase().replace(/\W+/g, "-")}-` : ""}${w.key}`, limit: l.name ? `${l.name} ${w.limit}` : w.limit, kind: l.name ? "part" : w.kind, used_pct: l.used, window_hours: l.hours, resets_at: l.at ? iso(l.at) : null, note: l.name || w.kind !== "budget" ? "" : "聊天、Codex 和代理工作共用這一份" };
  });
  const main = rows.find((r) => r.kind === "budget") ?? rows[0];
  if (main) main.cards = cards;
  if (v.credits) rows.push({ ...at, id: `chatgpt-${acc}-credits`, limit: "點數餘額", kind: "balance", used_pct: null, window_hours: null, resets_at: null, left: v.credits.unlimited ? "無限" : `${Math.round(Number(v.credits.balance)).toLocaleString("en-US")} 點`, note: Number(v.credits.balance) > 0 ? "每週額度用完後才會扣；網站沒有寫到期日" : "" });
  return rows;
}

// ---------- grok.com ----------
// Its usage panel asks two small binary (gRPC-web) questions without arguments. The answers have no names, only numbered fields.
type Field = { f: number; v: number | Uint8Array };
/** The fields of one protobuf message: whole numbers, 32-bit floats and nested bytes. */
export function fields(b: Uint8Array): Field[] {
  const out: Field[] = [];
  let i = 0;
  const varint = () => {
    let r = 0;
    for (let k = 1; i < b.length; k *= 128) {
      const x = b[i++];
      r += (x & 127) * k;
      if (x < 128) break;
    }
    return r;
  };
  while (i < b.length) {
    const tag = varint();
    const wire = tag % 8;
    const f = Math.floor(tag / 8);
    const view = new DataView(b.buffer, b.byteOffset);
    if (wire === 0) out.push({ f, v: varint() });
    else if (wire === 5) out.push({ f, v: view.getFloat32((i += 4) - 4, true) });
    else if (wire === 1) out.push({ f, v: view.getFloat64((i += 8) - 8, true) });
    else if (wire === 2) {
      const n = varint();
      out.push({ f, v: b.subarray(i, (i += n)) });
    } else throw new Told("用量資料的格式變了");
  }
  return out;
}
/** The message inside a gRPC-web answer: five bytes of header, then the data. */
export const message = (b64: string) => {
  const b = Uint8Array.from(Buffer.from(b64, "base64"));
  return b[0] === 0 ? b.subarray(5, 5 + new DataView(b.buffer, b.byteOffset).getUint32(1)) : new Uint8Array();
};
const sub = (m: Field[], f: number) => m.filter((x) => x.f === f && typeof x.v !== "number").map((x) => fields(x.v as Uint8Array));
const num = (m: Field[] | undefined, f: number) => (m?.find((x) => x.f === f && typeof x.v === "number")?.v as number) ?? 0; // zero is left out of the message
export function grokUsage(b64: string) {
  const [c] = sub(fields(message(b64)), 1);
  const start = num(c && sub(c, 4)[0], 1);
  const end = num(c && sub(c, 5)[0], 1);
  if (!c || !(end > start) || start < 1.6e9) throw new Told("用量資料的格式變了");
  return { used: num(c, 1), start, end, parts: sub(c, 7).map((p) => ({ product: num(p, 1), used: num(p, 2) })) };
}
const GROK_PART: Record<number, string> = { 6: "語音", 5: "Grok Build", 4: "聊天", 2: "Imagine" };
async function grok(tab: Tab, acc: string): Promise<Reading[]> {
  await tab.open();
  const v = await tab.job(
    `const ask = async (p) => { const r = await fetch("/" + p, { method: "POST", headers: { "content-type": "application/grpc-web+proto", "x-grpc-web": "1" }, body: new Uint8Array(5) }), g = r.headers.get("grpc-status"); if (!r.ok || (g && g !== "0")) throw new Error(g === "16" || g === "7" ? "status 401" : r.ok ? "grpc " + g : "status " + r.status); return btoa(String.fromCharCode(...new Uint8Array(await r.arrayBuffer()))); };
    return { usage: await ask("grok_api_v2.GrokBuildBilling/GetGrokCreditsConfig"), resets: await ask("prod_mc_billing.ConsumerUiSvc/GetRemainingResets").catch(() => null) };`,
    20_000,
  );
  if (v?.error) throw new Told(/status (401|403)/.test(v.error) ? "沒有登入，或被網站擋下" : `網站沒有給出用量（${v.error}）`);
  const u = grokUsage(v.usage);
  const hours = (u.end - u.start) / 3600;
  const resets = v.resets === null ? 0 : (fields(message(v.resets)).find((x) => typeof x.v === "number")?.v as number) ?? 0;
  const parts = among(u.parts.map((p) => ({ name: GROK_PART[p.product] ?? `其他（${p.product}）`, used: p.used })));
  return [{ id: `grok-${acc}-${windowName(hours).key}`, account: acc, product: "Grok", ...(({ limit, kind }) => ({ limit, kind }))(windowName(hours)), used_pct: u.used, window_hours: round(hours, 2), resets_at: iso(u.end), used_by: ["grok.com"], cards: resets ? [{ name: "重置卡", count: resets, expires_at: null }] : [], note: notes(parts, v.resets === null && NO_CARDS) }];
}

// ---------- gemini.google.com ----------
// The usage page brings its exact numbers along in its source: it is fetched as text from the site's robots.txt, never opened.
async function gemini(tab: Tab, acc: string): Promise<Reading[]> {
  await tab.open();
  const v: any = await tab.evaluate(`async () => { const r = await fetch("/usage"); if (!r.ok) return { bad: r.status }; if (/accounts\\.google\\./.test(r.url)) return { out: true };
    const s = (await r.text()).replace(/\\\\+"/g, '"');
    return { pools: [...s.matchAll(/"poolType":"([A-Z_]+)","percentageUsed":([\\d.]+),"remainingCredits":"(\\d+)","gxu":\\{"windowRefreshesAt":"([^"]+)"/g)].map((m) => ({ type: m[1], used: Number(m[2]), left: Number(m[3]), at: m[4] })) }; }`);
  if (v?.out) throw new Told("沒有登入");
  if (!v?.pools?.length) throw new Told("用量頁沒有給出數字（頁面可能改了）");
  const pool = (type: RegExp) => (v.pools as any[]).find((p) => type.test(p.type ?? "") && typeof p.used === "number");
  const row = (key: string, limit: string, kind: Reading["kind"], hours: number, p: any, shown: number | null = null): Reading => ({
    id: `gemini-${acc}-${key}`, account: acc, product: "Gemini", limit, kind, used_pct: p ? p.used * 100 : shown, window_hours: hours, resets_at: p?.at ? new Date(p.at).toISOString() : null, used_by: ["gemini.google.com"], note: p ? "" : "只讀到畫面上的百分比，沒讀到重置時間",
  });
  const week = pool(/WEEKLY/), five = pool(/FIVE_HOUR/);
  const rows = [row("week", "每週額度", "budget", 168, week), row("5h", "5 小時窗口", "window", 5, five)].filter((r) => r.used_pct !== null);
  // both are counted in the same credits: one full 5-hour window is only a small part of the week, so the week cannot be used up in one go
  const size = (p: any) => (p?.left > 0 && p.used < 1 ? p.left / (1 - p.used) : 0);
  if (size(week) && size(five) && week.at) {
    const share = (size(five) / size(week)) * 100, left = (1 - week.used) * 100;
    const most = reach(Infinity, Date.parse(week.at), { hours: 5, share, left: (1 - five.used) * share, resetsAt: five.at ? Date.parse(five.at) : Date.now() + 5 * HOUR });
    Object.assign(rows[0], { usable_pct: Math.min(left, most), note: `一個 5 小時窗口最多用掉它的 ${round(share)}%${most > left ? `，要用完，平均每個窗口要用到 ${Math.ceil((left / most) * 100)}%` : ""}` });
  }
  if (!rows.length) throw new Told("用量頁沒有給出數字（頁面可能改了）");
  return rows;
}

// ---------- kimi.com ----------
// Asked from its robots.txt with the signed-in page's own token, which lives 15 minutes and never leaves the page. Only the site's
// real page renews it, so that page is opened when the token is over, and at no other time.
/** Seconds until the token is over; an unreadable expiry fails closed. */
const KIMI_LEFT = `const left = (t) => { try { return JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp - Date.now() / 1000; } catch { return NaN; } };`;
const KIMI_SHORT: Record<string, [string, number]> = { ratelimit5h: ["5 小時窗口", 5], ratelimit7d: ["7 天窗口", 168], ratelimitCode5h: ["Kimi Code 5 小時窗口", 5], ratelimitCode7d: ["Kimi Code 7 天窗口", 168] };
/** The same day and time one month earlier; the last day of that month if it is shorter. */
export function monthBefore(ms: number): number {
  const d = new Date(ms), day = d.getUTCDate();
  d.setUTCDate(1), d.setUTCMonth(d.getUTCMonth() - 1);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d.getTime();
}
async function kimi(tab: Tab, acc: string): Promise<Reading[]> {
  const ask = async () => {
    await tab.open();
    return tab.job(
      `${KIMI_LEFT} const key = localStorage.access_token; if (!key || !Number.isFinite(left(key))) return { out: true }; if (left(key) < 10) return { over: true };
      const get = async (p) => { const r = await fetch("/apiv2/kimi.gateway.membership.v2.MembershipService/" + p, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + key }, body: "{}" }); if (!r.ok) throw new Error("status " + r.status); return r.json(); };
      let u; try { u = await get("GetSubscriptionStats"); } catch (e) { if (e.message === "status 401") return { over: true }; throw e; }
      const s = (await get("GetSubscription").catch(() => null))?.subscription, b = u.subscriptionBalance;
      return { total: b && { used: b.amountUsedRatio ?? null, code: b.kimiCodeUsedRatio ?? null, at: b.expireTime ?? null, keys: Object.keys(b) }, start: s?.currentStartTime ?? null, end: s?.currentEndTime ?? null, level: s?.goods?.membershipLevel ?? "",
        short: ${JSON.stringify(Object.keys(KIMI_SHORT))}.filter((k) => typeof u[k]?.ratio === "number").map((k) => ({ key: k, used: u[k].ratio })) };`,
      20_000,
    );
  };
  let v = await ask();
  if (v?.over) {
    // the tab goes there by itself: waiting for this heavy page to open took over a minute on a busy machine
    await tab.evaluate(`() => { setTimeout(() => location.replace("/settings/subscription"), 0); return 1; }`);
    const fresh = await until(() => tab.evaluate(`() => { ${KIMI_LEFT} const key = localStorage.access_token; return !!key && left(key) > 60; }`).catch(() => null), 60_000);
    if (!fresh) {
      // Leave the subscription app even on a failed renewal. The next
      // provider will use this same background tab.
      await tab.open().catch(() => {});
      throw new Told("登入過期了，網站沒有自動換新，可能要重新登入");
    }
    await Bun.sleep(3000); // it stores two tokens: leaving between them could end the login
    v = await ask();
  }
  if (v?.out || v?.over) throw new Told("沒有登入");
  if (v?.error) throw new Told(`網站沒有給出用量（${v.error}）`);
  const b = v?.total;
  // zero may be left out of the answer; a share under a name we do not know is not zero
  const strange = (b?.keys ?? []).some((k: string) => /ratio|used/i.test(k) && k !== "kimiCodeUsedRatio" && k !== "amountUsedRatio");
  if (!b?.at || (b.used !== null && typeof b.used !== "number") || (b.used === null && (strange || b.code > 0))) throw new Told("用量資料的格式變了");
  const end = Date.parse(b.at), start = v.start && v.end && Math.abs(Date.parse(v.end) - end) < HOUR ? Date.parse(v.start) : monthBefore(end);
  const at = { account: acc, product: "Kimi", plan: v.level === "LEVEL_FREE" ? "免費" : "", used_by: ["kimi.com"] }, used = (b.used ?? 0) * 100;
  return [
    { ...at, id: `kimi-${acc}-month`, limit: "每月額度", kind: "budget", used_pct: used, window_hours: round((end - start) / HOUR, 2), resets_at: new Date(end).toISOString(), note: b.code === null ? "" : among([{ name: "Kimi Code", used: b.code * 100 }, { name: "其他", used: used - b.code * 100 }]) },
    ...(v.short as { key: string; used: number }[]).map((s): Reading => ({ ...at, id: `kimi-${acc}-${s.key.replace("ratelimit", "").toLowerCase()}`, limit: KIMI_SHORT[s.key][0], kind: "window", used_pct: s.used * 100, window_hours: KIMI_SHORT[s.key][1], resets_at: null, note: "還不知道網站把重置時間寫在哪裡" })),
  ];
}

// ---------- deepseek.com ----------
// The chat publishes no number. What can be read is the prepaid money of the API, on the platform; its smallest page is the icon
// (robots.txt there is the whole app). Without a stored login nothing is asked: a missing token must never trigger an API request.
async function deepseek(tab: Tab, acc: string): Promise<Reading[]> {
  await tab.open();
  const v = await tab.job(
    `let key = null;
    try { key = JSON.parse(localStorage.userToken).value; } catch {}
    if (typeof key !== "string" || !key.trim() || /^(null|undefined)$/i.test(key)) return { out: true };
    if (key.split(".").length === 3) {
      try {
        const claims = JSON.parse(atob(key.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
        if (claims.exp && claims.exp * 1000 < Date.now() + 10000) return { out: true };
      } catch { return { out: true }; }
    }
    const r = await fetch("/api/v0/users/get_user_summary", { headers: { authorization: "Bearer " + key } }); if (!r.ok) throw new Error("status " + r.status);
    const a = await r.json(); if (a.code === 40002 || a.code === 40003) return { out: true }; const d = a.data?.biz_data; if (a.code !== 0 || a.data?.biz_code !== 0 || !d) throw new Error("code " + (a.code || a.data?.biz_code));
    const w = (l) => (l ?? []).map((x) => ({ currency: x.currency, money: x.balance })); return { paid: w(d.normal_wallets), gift: w(d.bonus_wallets) };`,
    20_000,
  );
  if (v?.error) throw new Told(`網站沒有給出 API 餘額（${v.error}）`);
  const at = { account: acc, product: "DeepSeek", used_pct: null, window_hours: null, resets_at: null };
  const chat = (note = ""): Reading => ({ ...at, id: `deepseek-${acc}-chat`, limit: "沒有公布上限", kind: "none", used_by: ["chat.deepseek.com"], note: notes("網站沒有公布用量數字", note) });
  if (v?.out) return [chat("API 餘額也沒讀到：platform.deepseek.com 沒有登入")];
  const sums = new Map<string, { all: number; gift: number }>();
  for (const [kind, list] of [["paid", v?.paid], ["gift", v?.gift]] as [string, { currency: string; money: string }[]][])
    for (const { currency, money } of list ?? []) {
      const x = money === null || money === "" ? NaN : Number(money), s = sums.get(currency) ?? { all: 0, gift: 0 };
      if (!currency || !Number.isFinite(x)) throw new Told("餘額資料的格式變了");
      sums.set(currency, { all: s.all + x, gift: s.gift + (kind === "gift" ? x : 0) });
    }
  if (!sums.size) throw new Told("餘額資料的格式變了");
  const show = (c: string, x: number) => ({ USD: money(x), CNY: money(x).replace("$", "¥") })[c] ?? `${money(x).slice(1)} ${c}`;
  const full = [...sums].filter(([, s]) => s.all !== 0), list = full.length ? full : [...sums].slice(0, 1); // an empty purse beside a full one says nothing
  return [chat(), ...list.map(([c, s]): Reading => ({ ...at, id: `deepseek-${acc}-api-${c.toLowerCase()}`, limit: "API 餘額", kind: "balance", left: show(c, s.all), used_by: ["platform.deepseek.com"], note: notes("預付給 API 用的，和網頁聊天分開", s.gift > 0 && `其中贈送 ${show(c, s.gift)}`) }))];
}

// ---------- Codex, the command line tool ----------
// Match the signed-in CLI locally. The probe returns only the opaque slot,
// never the email or the raw account response.
export function codexSlot(email:unknown,logins:Record<string,string>) {
  if (typeof email!=="string" || !email.includes("@")) return;
  const matches=Object.entries(logins).filter(([,login])=>login.toLowerCase()===email.toLowerCase());
  return matches.length===1?matches[0][0]:undefined;
}

export async function codex(host?:string,logins:Record<string,string>={}): Promise<Reading[]> {
  const command=host ? cliCommand("codex",host) : ["codex","app-server"];
  const p = Bun.spawn(command, { cwd: HOME, env: freshEnv(), stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const timer = setTimeout(() => p.kill(), 30_000);
  const send = (m: object) => (p.stdin.write(JSON.stringify(m) + "\n"), p.stdin.flush());
  send({ id: 1, method: "initialize", params: { clientInfo: { name: "pace", title: "pace", version: "1" }, capabilities: null } });
  try {
    let rest = "";
    let account=host?"remote":"?";
    const identify=Object.values(logins).some(login=>login.includes("@"));
    const limits=()=>send({id:2,method:"account/rateLimits/read",params:{excludeResetCreditDetails:true}});
    for await (const chunk of p.stdout.pipeThrough(new TextDecoderStream() as any) as unknown as AsyncIterable<string>) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop()!;
      for (const l of lines.filter((x) => x.trim())) {
        const m = JSON.parse(l);
        if (m.id === 1) {
          send({method:"initialized"});
          if (identify) send({id:3,method:"account/read",params:{refreshToken:false}});
          else limits();
        }
        if (m.id === 3) {
          account=codexSlot(m.result?.account?.email,logins)??(host?"unmatched-remote":"unmatched-local");
          limits();
        }
        if (m.id !== 2) continue;
        if (m.error) throw new Told("Codex 說它讀不到用量（可能登出了）");
        const s = m.result.rateLimits;
        return [s.primary, s.secondary].filter((w) => Number.isFinite(w?.resetsAt) && w.resetsAt>0 &&
          Number.isFinite(w.windowDurationMins) && w.windowDurationMins>0 &&
          Number.isFinite(w.usedPercent) && w.usedPercent>=0 && w.usedPercent<=100).map((w) => {
          const n = windowName(w.windowDurationMins / 60);
          return { id: `codex-${host?"ssh":"cli"}-${n.key}`, account, product: "Codex CLI", limit: n.limit, kind: n.kind, used_pct: w.usedPercent, window_hours: w.windowDurationMins / 60, resets_at: iso(w.resetsAt), used_by: ["Codex CLI"], plan: PLAN[s.planType] ?? s.planType ?? "" } satisfies Reading;
        });
      }
    }
    throw new Told("Codex 沒有回答");
  } finally {
    clearTimeout(timer);
    p.kill();
  }
}

// Google One is a separate balance. Zero is valid, missing data is not.
// Only inspect the current account label and the value following AI credits.
export async function google(tab:Tab, account:string, expected?:string):Promise<Reading[]> {
  if (!expected || !/^[^\s@]+@[^\s@]+$/.test(expected)) throw Error("Account mismatch");
  await tab.open();
  const result=await tab.evaluate(`async () => {
    const expected=${JSON.stringify(expected.toLowerCase())};
    for (let i=0;i<20;i++) {
      const addresses=Array.from(document.querySelectorAll("[aria-label]"),e=>e.getAttribute("aria-label"))
        .filter(s=>/google account/i.test(s)).flatMap(s=>s.toLowerCase().match(/[a-z0-9.+_-]+@[a-z0-9.-]+\\.[a-z]{2,}/g)??[]);
      if (addresses.length && !addresses.every(value=>value===expected)) return {mismatch:true};
      const lines=document.body.innerText.split("\\n").map(s=>s.trim()).filter(Boolean);
      const index=lines.indexOf("AI credits");
      if (addresses.length && index>=0 && /^([0-9]+|[0-9]{1,3}(,[0-9]{3})+)$/.test(lines[index+1]))
        return {balance:Number(lines[index+1].replaceAll(",",""))};
      await new Promise(resolve=>setTimeout(resolve,400));
    }
    return {};
  }`);
  if (result?.mismatch) throw Error("Account mismatch");
  if (!Number.isSafeInteger(result?.balance) || result.balance<0) throw Error("Billing unavailable");
  return [{id:"google-"+account+"-credits",account,product:"Google One",limit:"AI credits",
    kind:"balance",used_pct:null,window_hours:null,resets_at:null,left:result.balance+" credits"}];
}

export const WEB = { claude, chatgpt, grok, gemini, google, kimi, deepseek, console: consoleCredits };
