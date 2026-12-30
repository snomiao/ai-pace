import { expect, test } from "bun:test";
import { fields, grokUsage, message, monthBefore, WEB } from "./read.ts";

// a small writer, so that the test does not need a real answer
const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) + 128, ...varint(Math.floor(n / 128))]);
const int = (f: number, n: number) => [...varint(f * 8), ...varint(n)];
const float = (f: number, x: number) => [...varint(f * 8 + 5), ...new Uint8Array(new Float32Array([x]).buffer)];
const msg = (f: number, body: number[]) => [...varint(f * 8 + 2), ...varint(body.length), ...body];
const frame = (body: number[]) => Buffer.from([0, 0, 0, ...[body.length >> 8, body.length & 255], ...body, 0x80, 0, 0, 0, 3, 97, 58, 49]).toString("base64"); // data, then trailers
const START = 1_800_000_000;
const usage = (...inner: number[][]) => frame(msg(1, inner.flat()));

test("numbers, floats and nested messages", () => {
  expect(fields(Uint8Array.from([...int(1, 300), ...int(2, START), ...float(3, 12.5), ...msg(4, [1, 2])]))).toEqual([
    { f: 1, v: 300 }, { f: 2, v: START }, { f: 3, v: 12.5 }, { f: 4, v: Uint8Array.from([1, 2]) },
  ]);
});
test("a usage answer: share used, start and end, and what it went to", () => {
  const b64 = usage(float(1, 37), msg(4, int(1, START)), msg(5, int(1, START + 604_800)), msg(7, [...int(1, 6), ...float(2, 33)]), msg(7, int(1, 2)));
  expect(grokUsage(b64)).toEqual({ used: 37, start: START, end: START + 604_800, parts: [{ product: 6, used: 33 }, { product: 2, used: 0 }] });
});
test("nothing used yet: the number is missing from the answer and means 0", () => {
  expect(grokUsage(usage(msg(4, int(1, START)), msg(5, int(1, START + 604_800)))).used).toBe(0);
});
test("an answer in another shape is an error, never a number", () => {
  expect(() => grokUsage(usage(float(1, 37)))).toThrow("格式");
  expect(() => grokUsage(frame([]))).toThrow("格式");
});
test("an empty answer is an empty message", () => {
  expect(message(frame([]))).toHaveLength(0);
  expect(fields(message(frame([])))).toEqual([]);
});

// ---------- whole readers, with a tab that runs the page's code here and made-up answers of the site ----------
type Answer = object | string | { status: number };
const tab = (answers: Record<string, Answer>, seen: unknown = null, store: Record<string, string> = {}) => ({
  open: async () => {}, evaluate: async () => seen,
  job: async (js: string) => {
    const site = async (path: string) => {
      const a = answers[path];
      if (a === undefined) return new Response("", { status: 404 });
      return typeof a === "string" ? new Response(Buffer.from(a, "base64")) : "headers" in a ? new Response("", a as ResponseInit) : Response.json(a);
    };
    return new Function("fetch", "localStorage", `return (async () => { ${js} })()`)(site, store).catch((e: Error) => ({ error: e.message }));
  },
});
const HOUR = 3_600_000;
const at = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const claude = (usage: object, more: Record<string, Answer> = {}) => {
  const base = "/api/organizations/o", u = { limits: [], seven_day: { utilization: 8, utilization_precise: 7.8, resets_at: at(12) }, cedar_ember: { grants: [] }, ...usage };
  return WEB.claude(tab({ "/api/organizations": [{ uuid: "o", capabilities: ["chat"], rate_limit_tier: "default_claude_max_20x" }], [`${base}/usage?cedar_ember=1&skip_spend=1`]: u, [`${base}/usage`]: u, ...more }), "9", "");
};
const duet = { limit_dollars: 500, used_dollars: 17, resets_at: at(12), ends_at: at(300) };

test("Claude: money with a limit per day says what of the week can still be used, and the day is a window of its own", async () => {
  const rows = await claude({ maple_sundial: { ...duet, daily_limit_dollars: 75, daily_remaining_dollars: 58, daily_resets_at: at(12) } });
  const week = rows.find((r) => r.id === "claude-9-duet")!, day = rows.find((r) => r.id === "claude-9-duet-24h")!;
  expect(week).toMatchObject({ kind: "budget", left: "$483.00", amount: { limit: 500, usable: 58 } });
  expect(week.usable_pct).toBeCloseTo(11.6);
  expect(week.note).toContain("每 24 小時最多用 $75.00");
  expect(day).toMatchObject({ kind: "window", window_hours: 24, left: "$58.00" });
  expect(day.used_pct).toBeCloseTo(22.67, 1);
});
test("Claude: without a limit per day all of it can be used and there is no such row", async () => {
  const rows = await claude({ maple_sundial: { ...duet, daily_limit_dollars: null } });
  expect(rows.map((r) => r.id)).toEqual(["claude-9-week", "claude-9-duet"]);
  expect(rows[1].amount!.usable).toBe(483);
});
test("Claude: a gift that nobody has touched yet is read like any other, and one we do not know gets no pace", async () => {
  const rows = await claude({ maple_sundial: { limit_dollars: 500, used_dollars: null, resets_at: null, total_limit_dollars: 3500, total_used_dollars: null, daily_limit_dollars: 75 }, new_gift: { limit_dollars: 20, used_dollars: 5, resets_at: at(400) } });
  expect(rows.find((r) => r.id === "claude-9-duet")).toMatchObject({ used_pct: 0, usable_pct: 100, resets_at: null, left: "$500.00", note: "每 24 小時最多用 $75.00；總額 $3,500.00" });
  expect(rows.find((r) => r.id === "claude-9-duet-24h")).toMatchObject({ used_pct: 0, resets_at: null, left: "$75.00" });
  expect(rows.find((r) => r.id === "claude-9-new-gift")).toMatchObject({ used_pct: 25, window_hours: null, left: "$15.00" });
});
test("Claude: what the week went to, and cards that could not be read are not reported as none", async () => {
  const parts = { seven_day_breakdown: { rows: [{ key: "chat", percent_of_limit: 3 }, { key: "claude_code", percent_of_limit: 5 }, { key: "cowork", percent_of_limit: 0 }] } };
  expect((await claude(parts))[0].note).toContain("其中 Claude Code 5%、聊天 3%");
  expect((await claude({}))[0].note).not.toContain("沒讀到");
  expect((await claude({ cedar_ember: null }))[0].note).toContain("沒讀到有沒有重置卡");
});
test("Claude: a Fable card also gives back what Fable took from the week", async () => {
  const grants = [{ resets_left: 1, ends_at: at(1000), clears: ["seven_day_overage_included"], gives_back_weekly: true }, { resets_left: 1, ends_at: at(5), clears: ["seven_day", "seven_day_overage_included"] }];
  const rows = await claude({ cedar_ember: { grants }, limits: [{ kind: "weekly_scoped", percent: 5, resets_at: at(12), scope: { model: { display_name: "Fable" } } }], weekly_scoped_shares: [{ limit_index: 0, used_percent_of_weekly: 3, allowance_percent_of_weekly: 50 }] });
  expect(rows.map((r) => [r.id, r.cards?.map((c) => c.name)])).toEqual([["claude-9-week", ["每週重置卡"]], ["claude-9-week-fable", ["Fable 重置卡"]]]);
  expect(rows[1].note).toContain("現在約 3 點");
});
test("somebody who is logged out is told so, never shown a zero", async () => {
  const usageAsk = "/grok_api_v2.GrokBuildBilling/GetGrokCreditsConfig", cardsAsk = "/prod_mc_billing.ConsumerUiSvc/GetRemainingResets";
  const no = { status: 200, headers: { "grpc-status": "16" } }; // Grok says no with status 200 and an empty body
  const good = usage(float(1, 37), msg(4, int(1, START)), msg(5, int(1, START + 604_800)));
  await expect(WEB.grok(tab({ [usageAsk]: no, [cardsAsk]: no }), "9")).rejects.toThrow("沒有登入");
  expect((await WEB.grok(tab({ [usageAsk]: good, [cardsAsk]: no }), "9"))[0].note).toContain("沒讀到有沒有重置卡");
  expect((await WEB.grok(tab({ [usageAsk]: good, [cardsAsk]: frame(int(1, 2)) }), "9"))[0].cards).toEqual([{ name: "重置卡", count: 2, expires_at: null }]);
  await expect(WEB.claude(tab({ "/api/organizations": { status: 403, headers: {} } }), "9", "")).rejects.toThrow("沒有登入");
});
test("Gemini: a 5-hour window is a small part of the week, so a week that is nearly over cannot be used up", async () => {
  const pools = (hours: number) => ({ now: 40, week: 20, pools: [{ type: "GXU_FIVE_HOURLY", used: 0.4, left: 7200, at: at(2) }, { type: "GXU_WEEKLY", used: 0.2, left: 192_000, at: at(hours) }] });
  const [soon] = await WEB.gemini(tab({}, pools(7)), "9"), [late] = await WEB.gemini(tab({}, pools(150)), "9");
  expect(soon.usable_pct).toBeCloseTo(3 + 5); // the rest of this window and one more, 5% of the week each
  expect(late.usable_pct).toBeCloseTo(80);
  expect(late.note).toContain("最多用掉它的 5%");
});

// ---------- Kimi ----------
const token = (minutes: number) => `x.${Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + minutes * 60 })).toString("base64url")}.x`;
const KIMI = "/apiv2/kimi.gateway.membership.v2.MembershipService/";
const kimi = (stats: Answer, more: Record<string, Answer> = {}) => WEB.kimi(tab({ [`${KIMI}GetSubscriptionStats`]: stats, ...more }, null, { access_token: token(9) }), "9");
const month = (more: object = {}) => ({ subscriptionBalance: { type: "SUBSCRIPTION", amountUsedRatio: 0.25, expireTime: "2031-03-31T05:00:00Z", ...more } });

test("Kimi: the share of the month, with the period the site gives, or else one month back from the reset", async () => {
  const subscription = { currentStartTime: "2031-03-01T05:00:00Z", currentEndTime: "2031-03-31T05:00:00Z", goods: { membershipLevel: "LEVEL_FREE" } };
  const [row, ...rest] = await kimi(month(), { [`${KIMI}GetSubscription`]: { subscription } });
  expect(row).toMatchObject({ id: "kimi-9-month", kind: "budget", used_pct: 25, window_hours: 720, resets_at: "2031-03-31T05:00:00.000Z", plan: "免費" });
  expect(rest).toEqual([]);
  expect((await kimi(month()))[0].window_hours).toBe(31 * 24); // 28 February to 31 March
  expect(new Date(monthBefore(Date.parse("2031-01-14T01:00:00Z"))).toISOString()).toBe("2030-12-14T01:00:00.000Z");
});
test("Kimi: the part of Kimi Code and shorter limits are shown when the site gives them", async () => {
  const rows = await kimi({ ...month({ kimiCodeUsedRatio: 0.2 }), ratelimit5h: { ratio: 0.4 }, ratelimitCode7d: {} });
  expect(rows.map((r) => [r.id, r.kind, r.used_pct, r.window_hours])).toEqual([["kimi-9-month", "budget", 25, expect.any(Number)], ["kimi-9-5h", "window", 40, 5]]);
  expect(rows[0].note).toBe("其中 Kimi Code 20%、其他 5%");
});
test("Kimi: a zero left out of the answer is 0, an answer in another shape is an error", async () => {
  expect((await kimi(month({ amountUsedRatio: undefined })))[0].used_pct).toBe(0);
  await expect(kimi(month({ amountUsedRatio: undefined, usedShare: 0.3 }))).rejects.toThrow("格式");
  await expect(kimi({})).rejects.toThrow("格式");
});
test("Kimi: the real page is opened only when the login is over, once, and the tab goes back", async () => {
  const visit = async (first: string, renewed: string | null) => {
    const store: Record<string, string> = first ? { access_token: first } : {}, went: string[] = [];
    const t = { ...tab({ [`${KIMI}GetSubscriptionStats`]: month() }, true, store), open: async () => void went.push("reader page"), evaluate: async (js: string) => { if (js.includes("location.replace")) { went.push("/settings/subscription"); if (renewed) store.access_token = renewed; } return true; } };
    return { went, said: await WEB.kimi(t, "9").then((r) => r[0].used_pct, (e) => e.message) };
  };
  expect(await visit(token(9), null)).toEqual({ went: ["reader page"], said: 25 });
  expect(await visit("", null)).toEqual({ went: ["reader page"], said: "沒有登入" });
  const [good, bad] = await Promise.all([visit(token(-1), token(15)), visit(token(-1), token(-1))]);
  expect(good).toEqual({ went: ["reader page", "/settings/subscription", "reader page"], said: 25 });
  expect(bad).toEqual({ went: ["reader page", "/settings/subscription", "reader page"], said: "沒有登入" });
});

// ---------- DeepSeek ----------
const deepseek = (answer: Answer, store: Record<string, string> = { userToken: JSON.stringify({ value: "made-up" }) }) => WEB.deepseek(tab({ "/api/v0/users/get_user_summary": answer }, null, store), "9");
const purse = (paid: object[], gift: object[] = []) => ({ code: 0, data: { biz_code: 0, biz_data: { normal_wallets: paid, bonus_wallets: gift } } });

test("DeepSeek: the chat has no number and says so, the money of the API is a balance", async () => {
  const rows = await deepseek(purse([{ currency: "CNY", balance: "12.3456" }, { currency: "USD", balance: "0E-16" }], [{ currency: "CNY", balance: "2" }]));
  expect(rows[0]).toMatchObject({ id: "deepseek-9-chat", kind: "none", used_pct: null, note: "網站沒有公布用量數字" });
  expect(rows.slice(1).map((r) => [r.id, r.kind, r.used_pct, r.left])).toEqual([["deepseek-9-api-cny", "balance", null, "¥14.35"]]);
  expect(rows[1].note).toContain("其中贈送 ¥2.00");
  expect((await deepseek(purse([{ currency: "USD", balance: "0" }])))[1].left).toBe("$0.00");
});
test("DeepSeek: logged out is a note, not an error and not a zero, and nothing is asked without a login", async () => {
  const out = await deepseek({ code: 40003, msg: "INVALID_TOKEN", data: null });
  expect(out).toHaveLength(1);
  expect(out[0]).toMatchObject({ kind: "none", used_pct: null });
  expect(out[0].note).toContain("沒有登入");
  for (const store of [{}, { userToken: '{"value":null}' }] as Record<string, string>[]) expect(await deepseek({ status: 500, headers: {} }, store)).toEqual(out); // a question would have failed
  await expect(deepseek({ status: 500, headers: {} })).rejects.toThrow("status 500");
  await expect(deepseek(purse([{ currency: "CNY", balance: null }]))).rejects.toThrow("格式");
});
