import { describe, expect, test } from "bun:test";
import { evaluate, evenPct, finished, mergeShared, order, reach, recentRate, stateOf, type Point, type Reading } from "./pace.ts";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-01-08T00:00:00Z");
const at = (hours: number) => new Date(NOW + hours * HOUR).toISOString();
const weekly = (used: number | null, hoursLeft: number, more: Partial<Reading> = {}): Reading => ({
  id: "x-1-week", account: "1", product: "X", limit: "weekly", kind: "budget", used_pct: used, window_hours: 168, resets_at: at(hoursLeft), ...more,
});
const see = (r: Reading, points: Point[] = [], now = NOW) => evaluate(r, { read_at: at(0), now, points });

describe("the even pace", () => {
  test("follows the clock from the start of the window to its reset", () => {
    expect(evenPct(NOW + 168 * HOUR, 168, NOW)).toBe(0);
    expect(evenPct(NOW + 84 * HOUR, 168, NOW)).toBe(50);
    expect(evenPct(NOW + 42 * HOUR, 168, NOW)).toBe(75);
    expect(evenPct(NOW, 168, NOW)).toBe(100);
  });
  test("stays between 0 and 100 when a site's clock is off", () => {
    expect(evenPct(NOW + 200 * HOUR, 168, NOW)).toBe(0);
    expect(evenPct(NOW - HOUR, 168, NOW)).toBe(100);
  });
});

describe("ahead or behind", () => {
  test("ahead needs five points, level is less, behind is a point or more below the line", () => {
    expect(stateOf(55, 50)).toBe("ahead");
    expect(stateOf(54.9, 50)).toBe("level");
    expect(stateOf(50, 50)).toBe("level");
    expect(stateOf(49.1, 50)).toBe("level");
    expect(stateOf(48.9, 50)).toBe("behind");
  });
  test("a fresh window is not behind in its first hour", () => {
    expect(see(weekly(0, 167.9))).toMatchObject({ used_pct: 0, state: "level" });
    expect(see(weekly(0, 160))).toMatchObject({ state: "behind" });
  });
  test("near the reset only a used-up limit is good enough", () => {
    expect(stateOf(99, 98)).toBe("level");
    expect(stateOf(99.6, 98)).toBe("used_up");
  });
  test("a week that is half over with 30% used is 20 points behind and has 25 points to use now", () => {
    expect(see(weekly(30, 84))).toMatchObject({ used_pct: 30, even_pct: 50, ahead_pct: -20, state: "behind", left: "70%", left_pct: 70, to_aim_pct: 25 });
  });
  test("a used-up limit has nothing left to use, however early it is", () => {
    expect(see(weekly(100, 60))).toMatchObject({ state: "used_up", left_pct: 0, to_aim_pct: 0, projected_left_pct: 0, runs_out_at: null });
  });
});

describe("what will be left", () => {
  test("goes on at the average speed of this window", () => {
    expect(see(weekly(30, 84))).toMatchObject({ projected_left_pct: 40, runs_out_at: null });
    expect(see(weekly(0, 84)).projected_left_pct).toBe(100);
  });
  test("says when it runs out if that comes before the reset", () => {
    const r = see(weekly(80, 84)); // 80% in 84 hours: the rest takes 21 hours
    expect(r.projected_left_pct).toBe(0);
    expect(r.runs_out_at).toBe(at(21));
  });
  test("says how fast it has to go from now on", () => {
    expect(see(weekly(30, 84)).need_pct_per_hour).toBe(0.83);
    expect(see(weekly(96, 0.5)).need_pct_per_hour).toBe(8);
  });
  test("has no opinion in the first few percent of a window", () => {
    expect(see(weekly(0, 168))).toMatchObject({ even_pct: 0, ahead_pct: 0, projected_left_pct: null });
    expect(see(weekly(3, 4.96, { kind: "window", window_hours: 5 }))).toMatchObject({ used_pct: 3, projected_left_pct: null, runs_out_at: null }); // one message after the reset
    expect(see(weekly(8, 4.8, { kind: "window", window_hours: 5 })).runs_out_at).toBe(at(2.3));
  });
  test("does not change while the number gets older", () => {
    const fast = weekly(80, 84), slow = weekly(30, 84);
    const later = (r: Reading, hours: number) => evaluate(r, { read_at: at(0), now: NOW + hours * HOUR });
    expect(later(fast, 5).runs_out_at).toBe(at(21));
    expect(later(slow, 5)).toMatchObject({ projected_left_pct: 40, even_pct: 53 });
  });
});

describe("a shorter limit inside a budget", () => {
  const day = (left: number, hours: number) => ({ hours: 24, share: 75, left, resetsAt: NOW + hours * HOUR });
  test("lets through the rest of its window and one share for every window that still begins", () => {
    expect(reach(483, NOW + 12 * HOUR, day(58, 12))).toBe(58);
    expect(reach(483, NOW + 60 * HOUR, day(58, 12))).toBe(58 + 2 * 75);
    expect(reach(483, NOW + 61 * HOUR, day(58, 12))).toBe(58 + 3 * 75);
  });
  test("never more than what is left", () => {
    expect(reach(100, NOW + 60 * HOUR, day(58, 12))).toBe(100);
    expect(reach(483, NOW + 12 * HOUR, day(-1, 12))).toBe(0);
  });
  test("two resets at the same moment are one, although a site gives them some parts of a second apart", () => {
    expect(reach(483, NOW + 12 * HOUR, day(58, 12 - 1 / 7200))).toBe(58);
  });
  test("only what can be used counts for the speed; the rest is lost whatever happens", () => {
    const r = see(weekly(4, 12, { usable_pct: 12 }));
    expect(r).toMatchObject({ state: "behind", left_pct: 96, usable_pct: 12, to_aim_pct: 12, need_pct_per_hour: 1, runs_out_at: null });
    expect(see(weekly(50, 100, { usable_pct: 5 }))).toMatchObject({ projected_left_pct: 45, runs_out_at: null }); // 50 used in 68 hours would be all of it
  });
  test("when it is gone and does not come back in time, nothing can be done about the rest", () => {
    expect(see(weekly(15, 12, { usable_pct: 0 }))).toMatchObject({ state: "used_up", left_pct: 85, usable_pct: 0, to_aim_pct: 0, need_pct_per_hour: 0 });
  });
  test("without one everything that is left can be used", () => {
    expect(see(weekly(30, 84)).usable_pct).toBe(70);
    expect(see(weekly(null, 84)).usable_pct).toBeNull();
  });
});

describe("numbers that are missing or over", () => {
  test("a limit without a number is unknown, not zero", () => {
    expect(see(weekly(null, 84))).toMatchObject({ used_pct: null, even_pct: null, ahead_pct: null, left: null, state: "unknown", projected_left_pct: null });
  });
  test("after the reset the old number is gone and says so", () => {
    const r = see(weekly(30, 1, { left: "$70" }), [], NOW + 2 * HOUR);
    expect(r).toMatchObject({ used_pct: null, resets_at: null, left: null, state: "unknown" });
    expect(r.note).toContain("重置");
  });
  test("without a reset time there is a used share but no pace", () => {
    expect(see(weekly(18, 0, { resets_at: null }))).toMatchObject({ used_pct: 18, left_pct: 82, even_pct: null, state: "unknown" });
  });
  test("is stale after half an hour", () => {
    expect(evaluate(weekly(30, 84), { read_at: at(-0.4), now: NOW }).stale).toBe(false);
    expect(evaluate(weekly(30, 84), { read_at: at(-0.6), now: NOW }).stale).toBe(true);
    expect(evaluate(weekly(30, 84), { read_at: null, now: NOW }).stale).toBe(true);
  });
  test("reset cards that expired or were used are not shown", () => {
    const cards = [{ name: "a", count: 1, expires_at: at(1) }, { name: "b", count: 1, expires_at: at(-1) }, { name: "c", count: 0, expires_at: at(9) }, { name: "d", count: 2, expires_at: null }];
    expect(see(weekly(30, 84, { cards })).cards.map((c) => c.name)).toEqual(["a", "d"]);
  });
});

describe("the speed of the last hours", () => {
  const resets = NOW + 84 * HOUR;
  const p = (hoursAgo: number, used: number, r = resets): Point => ({ at: NOW - hoursAgo * HOUR, used, resets: r });
  test("is points per hour between the first and the last reading", () => {
    expect(recentRate([p(5, 1), p(1, 10), p(0.5, 11), p(0, 13)], resets, NOW)).toBe(3);
  });
  test("needs at least 20 minutes and only looks at this window", () => {
    expect(recentRate([p(0.2, 10), p(0, 13)], resets, NOW)).toBeNull();
    expect(recentRate([p(1, 90, NOW - HOUR / 2), p(0, 1)], resets, NOW)).toBeNull();
  });
  test("starts over when a reset card was used", () => {
    expect(recentRate([p(1.5, 80), p(1, 90), p(0.8, 0), p(0, 4)], resets, NOW)).toBeCloseTo(5);
  });
});

describe("order", () => {
  test("behind and soonest first, then level, ahead and used up; short windows and caps after the budgets", () => {
    const row = (id: string, used: number | null, hoursLeft: number, kind: Reading["kind"] = "budget") => see(weekly(used, hoursLeft, { id, kind }));
    const rows = [
      row("used-up", 100, 10), row("ahead", 90, 84), row("behind-late", 10, 90), row("behind-soon", 40, 12), row("level", 51, 84),
      row("cap", 0, 5, "part"), row("window", 0, 2, "window"), row("unread", null, 84), row("silent", null, 84, "none"),
    ];
    expect(order(rows).map((r) => r.id)).toEqual(["behind-soon", "behind-late", "unread", "level", "ahead", "used-up", "window", "cap", "silent"]);
  });
  test("with the same reset the one with more to use comes first", () => {
    expect(order([see(weekly(40, 12, { id: "a" })), see(weekly(4, 12, { id: "b" }))]).map((r) => r.id)).toEqual(["b", "a"]);
    expect(order([see(weekly(4, 12, { id: "capped", usable_pct: 12 })), see(weekly(40, 12, { id: "a" }))]).map((r) => r.id)).toEqual(["a", "capped"]);
  });
});

describe("a tool that shares a web account's limit", () => {
  const web = [{ reading: weekly(20, 84, { used_by: ["site"] }), read_at: at(-0.2) }, { reading: weekly(34, 140, { id: "x-2-week" }), read_at: at(-0.1) }];
  test("same length and same reset: one row, the newer number, both users", () => {
    const tool = [{ reading: weekly(21, 84, { id: "tool", resets_at: new Date(NOW + 84 * HOUR + 4000).toISOString() }), read_at: at(0) }];
    const out = mergeShared(web, tool, "Tool");
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ read_at: at(0), reading: { id: "x-1-week", used_pct: 21, used_by: ["site", "Tool"] } });
    expect(web[0].reading.used_pct).toBe(20); // the input is left alone
  });
  test("an older number does not replace a newer one", () => {
    expect(mergeShared(web, [{ reading: weekly(5, 84, { id: "tool" }), read_at: at(-3) }], "Tool")[0].reading).toMatchObject({ used_pct: 20, used_by: ["site", "Tool"] });
  });
  test("a window nobody has used yet moves its reset along: still the same limit", () => {
    const fresh = (id: string, read: number, used = 0) => ({ reading: weekly(used, 168 + read, { id }), read_at: at(read) });
    expect(mergeShared([fresh("web", -0.4)], [fresh("tool", 0)], "Tool").map((d) => d.reading.id)).toEqual(["web"]);
    expect(mergeShared([fresh("web", -0.4, 3)], [fresh("tool", 0)], "Tool")).toHaveLength(2);
  });
  test("another reset is another account: it stays on its own", () => {
    expect(mergeShared(web, [{ reading: weekly(5, 30, { id: "tool" }), read_at: at(0) }], "Tool").map((d) => d.reading.id)).toEqual(["x-1-week", "x-2-week", "tool"]);
  });
  test("nearby resets prefer one exact match and otherwise leave the tool separate",()=>{
    const near = {reading:weekly(14,84.001,{id:"near",account:"2"}),read_at:at(-1)};
    const tool = {reading:weekly(55,84,{id:"tool"}),read_at:at(0)};
    const out=mergeShared([near,web[0]],[tool],"Tool");
    expect(out.map(d=>d.reading.used_pct)).toEqual([14,55]);
    const duplicate={...near,reading:{...near.reading,resets_at:at(84)}};
    expect(mergeShared([duplicate,web[0]],[tool],"Tool")).toHaveLength(3);
    expect(mergeShared([near,web[0]],[{...tool,reading:weekly(55,84.002)}],"Tool")).toHaveLength(3);
  });
});

test("finished windows keep the last number before the reset, newest first", () => {
  const points = [
    { at: NOW - 200 * HOUR, used: 50, resets: NOW - 170 * HOUR }, { at: NOW - 171 * HOUR, used: 71.23, resets: NOW - 170 * HOUR + 3000 },
    { at: NOW - 3 * HOUR, used: 96, resets: NOW - 2 * HOUR }, { at: NOW, used: 1, resets: NOW + 166 * HOUR },
  ];
  expect(finished(points, NOW).map((w) => w.used_pct)).toEqual([96, 71.2]);
});
test("a window that a reset card cut short is not counted as expired", () => {
  const points = [{ at: NOW - 30 * HOUR, used: 98, resets: NOW - HOUR }, { at: NOW - 29 * HOUR, used: 0, resets: NOW + 139 * HOUR }];
  expect(finished(points, NOW)).toEqual([]);
});
