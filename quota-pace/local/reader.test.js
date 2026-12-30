import { test, expect } from "bun:test";
import { localFeed, projector, reader } from "./reader.js";
import { chooseReader, fromSummary } from "./server.js";
import { cardReading, evaluate } from "./pace.js";

const time = "2030-04-11T12:00:00Z", now = Date.parse(time);
const input = { id: "secret-id", account: "secret-name", product: "ChatGPT", limit: "secret-title",
  kind: "budget", plan: "secret-plan", used_pct: 10, window_hours: 168, read_at: time,
  resets_at: "2030-04-14T12:00:00Z", used_by: ["secret-site", "Codex CLI"], cards: [] };
const status = { sources: [], finished: [] };
const project = (data, meta = status) => projector()(data, meta, now);

test("one source must be chosen, loopback only, without redirects or credentials", async () => {
  expect(() => chooseReader("", [])).toThrow();
  expect(() => chooseReader("http://127.0.0.1:1234", ["--standalone"])).toThrow();
  for (const bad of ["https://example.invalid", "http://localhost:1234", "http://127.0.0.1:1234/x",
    "http://name:pass@127.0.0.1:1234", "http://127.0.0.1:1234?file=a"]) {
    expect(() => localFeed(bad)).toThrow();
  }
  const calls = [];
  const read = localFeed("http://127.0.0.1:1234", async (url, options) => {
    calls.push([url.pathname, options.redirect, options.method ?? "GET"]);
    return url.pathname === "/data.json" ? Response.json([input]) : new Response(null, { status: 502 });
  });
  expect(await reader(read)()).toMatchObject({ missingStatus: true, rows: [{ used: 10 }] });
  expect(calls).toEqual([["/data.json","error","GET"],["/status.json","error","GET"]]);
});

test("allowlists cover limits, errors, balances, sources, cards and prior resets", () => {
  const snapshot = project([
    { ...input, error: "secret-error", note: "secret-note", cards: [{ name: "secret-label", count: 1 }] },
    { ...input, kind: "balance", left: "secret-credits" },
    { ...input, kind: "none", product: "secret-service" }
  ], {
    reading: "secret-source", sources: [{ label: "ChatGPT", account: input.account, name: "secret-source",
      error: "secret-error", read_at: time }],
    finished: [{ ...input, resets_at: time, left_pct: 90 }]
  });
  expect(JSON.stringify(snapshot)).not.toContain("secret");
  expect(snapshot.sources[0]).toMatchObject({ active: true, error: "Read failed" });
  expect(snapshot.finished[0].account).toBe(snapshot.rows[0].account);
  expect(snapshot.rows[1].balance).toBeNull();
});

test("optional coverage hints are never numbers and yield to actual readings", async () => {
  const request = async url => Response.json(url.pathname === "/data.json" ? [input] : status);
  const read = localFeed("http://127.0.0.1:1234", request, "Gemini:expired,ChatGPT,secret");
  const result = await reader(read)();
  expect(result.rows).toHaveLength(2);
  expect(result.rows[1]).toMatchObject({ product:"Gemini", kind:"none", used:null, read:null,
    untracked:"Session expired at last check" });
  expect(result.rows[0].untracked).toBeNull();
});

test("one shared CLI/web budget is counted once while different slots stay distinct", () => {
  const { rows } = project([input, { ...input, read_at: "2030-04-11T11:30Z", used_pct: 0 },
    { ...input, account: "2" }, { ...input, account: "3" }]);
  expect(rows).toHaveLength(3);
  expect(new Set(rows.map(r => r.account)).size).toBe(3);
  expect(rows[0]).toMatchObject({ tools: ["Codex CLI"], used: 10 });
});

test("unread cards, no cards, known inventory, missing expiry and unsupported limits differ", () => {
  const convert = overrides => project([{ ...input, ...overrides }]).rows[0];
  expect(convert({ note: "這次沒讀到有沒有重置卡" }).cardStatus).toBe("unread");
  expect(convert({ cards: null }).cardStatus).toBe("unread");
  expect(convert({}).cardStatus).toBe("read");
  expect(convert({ kind: "window" }).cardStatus).toBeNull();
  expect(convert({ cards: [{ count: 1, name: "Weekly reset", expires_at: time }, { count: 2 }] })
    .cards).toEqual([{ count: 1, name: "Weekly reset", expires: now },
      { count: 2, name: "Reset card", expires: null }]);
  expect(convert({ cards: [{ count: 9, expires_at: "bad" }] }).cardStatus).toBe("unread");
});

test("a newer CLI reading does not make a website's old card inventory fresh", () => {
  const old = "2030-04-11T11:00:00Z";
  const { rows } = project([{ ...input, cards: [{ count: 2 }] }], {
    sources: [{ label: input.product, account: input.account, read_at: old, error: "401" }],
    finished: []
  });
  const budget = evaluate(rows[0], now);
  expect(budget).toMatchObject({ stale: false, read: now, error: "" });
  expect(cardReading(budget, now)).toMatchObject({ stale: true, read: Date.parse(old), error: "Signed out" });
});

test("a failure of the status endpoint alone retains history and accepts fresh usage", async () => {
  const previous = { ...input, left_pct: 12, resets_at: time };
  let available = true;
  const get = reader(async () => available ? { data: [input], status: { sources: [], finished: [previous] } }
    : { data: [{ ...input, used_pct: 17 }], status: null }, { clock: () => now });
  const good = await get();
  available = false;
  const partial = await get();
  expect(partial.missingStatus).toBe(true);
  expect(partial.finished).toEqual(good.finished);
  expect(partial.rows[0].used).toBe(17);
});

test("credits, short caps, historic leftovers and missing or malformed values", () => {
  const { rows, finished, partial } = project([null, { ...input, amount: { unit: "$", used: 25, limit: 250, usable: 15 } },
    { ...input, kind: "balance", left: "1,234 點" }, { ...input, kind: "window", used_pct: "bad" },
    { ...input, kind: "part", used_pct: null }], { sources: [], finished: [
      { ...input, left_pct: 15, resets_at: time }, { ...input, left_pct: 10 }
    ] });
  expect(partial).toBe(true);
  expect(rows[0].capacity).toBe(6);
  expect(rows[1].balance).toBe("1,234 credits");
  expect(rows[2]).toMatchObject({ used: null, error: "Invalid reading" });
  expect(rows[3].used).toBeNull();
  expect(finished.map(r => r.left)).toEqual([15]);
});

test("concurrent tabs share reads, partial failures retain timestamps and recover", async () => {
  let calls = 0;
  const get = reader(async () => {
    switch (++calls) {
      case 1: return { data: [input], status };
      case 2: return { data: [{ ...input, used_pct: null, error: "expired session" }], status };
      case 3: throw Error("offline");
      case 4: return { data: [{}] };
      default: return { data: [{ ...input, used_pct: 41 }], status };
    }
  }, { clock: () => now + calls });
  const [first, same] = await Promise.all([get(), get()]);
  expect(same).toEqual(first);
  expect(calls).toBe(1);
  expect((await get()).rows[0]).toMatchObject({ stale: true, used: 10, read: now, error: "Signed out" });
  for (let i = 0; i < 2; i++) {
    expect(await get()).toMatchObject({ offline: true, checked: now + 2 });
  }
  expect((await get()).rows[0]).toMatchObject({ error: "", used: 41 });
  expect(calls).toBe(5);
  await expect(reader(async () => ({ data: [] }))()).rejects.toThrow("No snapshot");
});

test("explicit standalone mode retains CLI windows without inventing card counts", () => {
  const { data, status } = fromSummary({ pools: [{ pool: "codex", count: 1, meters: [{
    used_pct: 12, window_hours: 168, fetched_at: time, freshness: { state: "fresh" },
    metadata: { credits: { balance: 200 }, other_window: { window_hours: 5, used_pct: 71 } }
  }] }], errors: [] });
  const { rows } = project(data, status);
  expect(rows.map(r => r.kind)).toEqual(["budget", "window", "balance"]);
  expect(rows[0].cardStatus).toBeNull();
  expect(rows[2].balance).toBe("200 credits");
});
