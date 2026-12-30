// Even-pace maths for usage limits that reset. No I/O in here.
//
// A limit of W hours that resets at R should be used up evenly: after a third of the window a third
// should be gone. Whatever is left at R is lost, so the aim is to stay a little ahead of that line.

/** How many points ahead of the even pace we want to be. One point is 1% of the limit. */
export const AIM = 5;
/** Less than this below the line is not behind yet: most sites only give whole percents, and every window starts at 0. */
export const SLACK = 1;
/** A number older than this is shown as old. */
export const STALE_MINUTES = 30;
/** No forecast in the first few percent of a window: one whole percent after two minutes would say "gone within three hours". */
export const EARLY = 3;
const HOUR = 3_600_000;

/** A voucher that sets a used-up limit back to zero. */
export type Card = { name: string; count: number; expires_at: string | null };

/** What a source says about one limit. Percentages are 0 to 100, times are ISO 8601. */
export type Reading = {
  id: string;
  five_hour_disabled?: boolean;
  via?: "cswap" | "Claude Code" | "Codex CLI";
  account: string;
  product: string;
  limit: string;
  /**
   * budget:  what is not used by the reset is lost
   * window:  a short speed limit inside a budget (5 hours)
   * part:    a cap on one model inside a budget
   * balance: an amount without a reset
   * none:    the site publishes no number
   */
  kind: "budget" | "window" | "part" | "balance" | "none";
  used_pct: number | null;
  window_hours: number | null;
  resets_at: string | null;
  left?: string | null;
  /** Points that shorter limits inside this one still let through before the reset (see `reach`). Left out if there are none. */
  usable_pct?: number;
  /** For limits in money: lets the page say what is left, and what of it can still be used, in the same unit. */
  amount?: { used: number; limit: number; unit: string; usable?: number };
  cards?: Card[];
  used_by?: string[];
  plan?: string;
  note?: string;
};

export type State = "behind" | "level" | "ahead" | "used_up" | "unknown";

/** One entry of /data.json. */
export type Row = {
  id: string;
  five_hour_disabled?: boolean;
  via?: Reading["via"];
  account: string;
  product: string;
  limit: string;
  used_pct: number | null;
  even_pct: number | null;
  ahead_pct: number | null;
  resets_at: string | null;
  left: string | null;
  cards: Card[];
  read_at: string | null;
  note: string;
  kind: Reading["kind"];
  state: State;
  left_pct: number | null;
  /** What of it can still be used before the reset. Less than left_pct when a shorter limit inside it stands in the way. */
  usable_pct: number | null;
  /** Points to use right now to be as far ahead as we want. */
  to_aim_pct: number | null;
  /** Left at the reset if it goes on at the average speed of this window. */
  projected_left_pct: number | null;
  /** When it is used up at that speed, if that is before the reset. */
  runs_out_at: string | null;
  /** Speed needed from now on to use all that can be used, and the speed of the last two hours, in points per hour. */
  need_pct_per_hour: number | null;
  previous_samples?: [number, number][];
  usage_samples?: [number, number][];
  recent_pct_per_hour: number | null;
  window_hours: number | null;
  amount: Reading["amount"] | null;
  used_by: string[];
  plan: string;
  stale: boolean;
  error: string;
};

/** One earlier reading of the same limit, times in ms. */
export type Point = { at: number; used: number; resets: number };

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const round = (x: number, digits = 1) => Math.round(x * 10 ** digits) / 10 ** digits;
const iso = (ms: number) => new Date(ms).toISOString();

/** What an even pace would have used by now, in percent. */
export function evenPct(resetsAt: number, windowHours: number, now: number): number {
  return clamp((1 - (resetsAt - now) / HOUR / windowHours) * 100, 0, 100);
}

/** used_up: nothing more can be used before the reset, because it is gone or because a shorter limit inside it is. */
export function stateOf(used: number, even: number, usable = 100 - used): State {
  if (usable <= 0.5) return "used_up";
  if (used >= Math.min(100, even + AIM)) return "ahead";
  return used >= even - SLACK ? "level" : "behind";
}

/**
 * What a shorter limit inside a budget still lets through before the budget's own reset: the rest of the running
 * window, then one share for every further window that begins before the reset. All in the unit of the budget.
 */
export function reach(left: number, resetsAt: number, inner: { hours: number; share: number; left: number; resetsAt: number }): number {
  const more = Math.max(0, Math.ceil((resetsAt - inner.resetsAt) / HOUR / inner.hours - 0.01));
  return clamp(inner.left + more * inner.share, 0, left);
}

const TEN_MINUTES = 600_000;
/** Same window, although some sites move the reset by a few seconds from one answer to the next. */
const sameWindow = (a: number, b: number) => Math.abs(a - b) < TEN_MINUTES;

// Keep the first and last observed values and bound the size of each snapshot.
export function usageSamples(points: Point[], resets: number, start: number, seen: number): [number, number][] {
  const window = points.filter(p => sameWindow(p.resets, resets) && p.at >= start && p.at < seen)
    .sort((a,b) => a.at - b.at);
  const count = Math.min(window.length, 96);
  return Array.from({length:count}, (_,i) => {
    const p = window[Math.round(i * (window.length - 1) / Math.max(1,count - 1))];
    return [p.at, p.used];
  });
}

/** Points per hour over the last hours, or null while there is too little to go by. Starts over after a reset card was used. */
export function recentRate(points: Point[], resetsAt: number, now: number, hours = 2): number | null {
  let recent = points.filter((p) => sameWindow(p.resets, resetsAt) && now - p.at <= hours * HOUR);
  const drop = recent.findLastIndex((p, i) => i > 0 && p.used < recent[i - 1].used - 1);
  if (drop > 0) recent = recent.slice(drop);
  const first = recent[0];
  const last = recent.at(-1);
  if (!first || !last || last.at - first.at < HOUR / 3) return null;
  return Math.max(0, ((last.used - first.used) / (last.at - first.at)) * HOUR);
}

/** Everything the dashboard and local consumers want to know about one limit at this moment. */
export function evaluate(
  r: Reading,
  { read_at, now, points = [], error = "" }: { read_at: string | null; now: number; points?: Point[]; error?: string },
): Row {
  const resets = r.resets_at ? Date.parse(r.resets_at) : NaN;
  const over = resets <= now; // the window ended after this was read, so the number belongs to the past
  const used = over || r.used_pct === null ? null : clamp(r.used_pct, 0, 100);
  const even = used !== null && r.window_hours && resets > now ? evenPct(resets, r.window_hours, now) : null;
  const usable = used === null ? null : Math.min(100 - used, r.usable_pct ?? 100);
  const hoursLeft = (resets - now) / HOUR;
  const start = resets - (r.window_hours ?? 0) * HOUR;
  // the number tells how fast it went until it was read, not until now
  const seen = read_at ? Math.min(Date.parse(read_at), now) : now;
  const evenThen = even === null ? 0 : evenPct(resets, r.window_hours!, seen);
  const projected = evenThen >= EARLY ? (used! / evenThen) * 100 : null;
  const recent = used !== null && resets > now ? recentRate(points, resets, now) : null;
  const pct = (x: number | null) => (x === null ? null : round(x));
  return {
    id: r.id,
    ...(r.five_hour_disabled && {five_hour_disabled:true}),
    ...(r.via && {via:r.via}),
    account: r.account,
    product: r.product,
    limit: r.limit,
    used_pct: pct(used),
    even_pct: pct(even),
    ahead_pct: used !== null && even !== null ? round(used - even) : null,
    resets_at: over || !r.resets_at ? null : iso(resets),
    left: over ? null : (r.left ?? (used !== null ? `${round(100 - used)}%` : null)),
    cards: (r.cards ?? []).filter((c) => c.count > 0 && !(c.expires_at && Date.parse(c.expires_at) <= now)).map((c) => ({ ...c, expires_at: c.expires_at && iso(Date.parse(c.expires_at)) })),
    read_at,
    note: over ? "這一期已經重置，等下一次讀取" : (r.note ?? ""),
    kind: r.kind,
    state: used !== null && even !== null ? stateOf(used, even, usable!) : usable !== null && usable <= 0.5 ? "used_up" : "unknown",
    left_pct: pct(used === null ? null : 100 - used),
    usable_pct: pct(usable),
    to_aim_pct: used !== null && even !== null ? round(clamp(Math.min(100, even + AIM) - used, 0, usable!)) : null,
    projected_left_pct: projected === null ? null : round(Math.max(0, 100 - projected, 100 - used! - usable!)),
    runs_out_at: projected !== null && projected > 100 && usable! > 0.5 && used! + usable! > 99.9 ? iso(start + ((seen - start) * 100) / used!) : null,
    need_pct_per_hour: usable !== null && hoursLeft > 0 ? round(usable / hoursLeft, 2) : null,
    ...((r.kind === "budget" || r.kind === "window" || r.kind === "part") && even !== null ? {
      usage_samples: usageSamples(points,resets,start,seen),
      previous_samples: seen >= start ? usageSamples(points,start,start - (resets - start),start + 1) : []
    } : {}),
    recent_pct_per_hour: recent === null ? null : round(recent, 2),
    window_hours: r.window_hours,
    amount: over ? null : (r.amount ?? null),
    used_by: r.used_by ?? [],
    plan: r.plan ?? "",
    stale: !read_at || now - Date.parse(read_at) > STALE_MINUTES * 60_000,
    error,
  };
}

const BY_KIND = { budget: 0, window: 1, part: 2, balance: 3, none: 4 };
const BY_STATE = { behind: 0, unknown: 1, level: 2, ahead: 3, used_up: 4 };

/**
 * Most urgent first: what is behind the pace and resets soonest. Budgets come before the short windows and
 * the caps inside them, because an unused 5-hour window comes back and an unused budget does not.
 */
export function order(rows: Row[]): Row[] {
  const when = (r: Row) => (r.resets_at ? Date.parse(r.resets_at) : Infinity);
  const soonest = (a: Row, b: Row) => (when(a) === when(b) ? 0 : when(a) - when(b));
  return [...rows].sort(
    (a, b) =>
      BY_KIND[a.kind] - BY_KIND[b.kind] ||
      BY_STATE[a.state] - BY_STATE[b.state] ||
      soonest(a, b) ||
      (b.usable_pct ?? 0) - (a.usable_pct ?? 0) || // the same reset: first the one that has more to use
      a.id.localeCompare(b.id),
  );
}

export type Dated = { reading: Reading; read_at: string };

/** A window starts at its first use. Until then every answer puts its reset one full window ahead of itself. */
const untouched = ({ reading: r, read_at }: Dated) =>
  r.used_pct === 0 && r.window_hours !== null && r.resets_at !== null && sameWindow(Date.parse(r.resets_at), Date.parse(read_at) + r.window_hours * HOUR);

/**
 * A command line tool draws on the plan of one of the web accounts. If its limit has the same length and the
 * same reset as one we know, it is that limit: note who uses it and keep the newer number. Otherwise it stays on its own.
 */
export function sharedWindow(web:Dated[],t:Dated) {
  const tool=t.reading;
  const candidates=web.filter(d=>{
    const r=d.reading;
    if (tool.product==="Codex CLI" && (r.product!=="ChatGPT" ||
        (!["?","remote"].includes(tool.account) && r.account!==tool.account))) return false;
    return r.kind===tool.kind && r.window_hours===tool.window_hours &&
      r.resets_at!==null && tool.resets_at!==null &&
      (sameWindow(Date.parse(r.resets_at),Date.parse(tool.resets_at)) || (untouched(d) && untouched(t)));
  });
  // Multiple accounts can reset within seconds of each other.
  const exact=candidates.filter(d=>Date.parse(d.reading.resets_at!)===Date.parse(tool.resets_at!));
  return exact.length===1?exact[0]:candidates.length===1?candidates[0]:undefined;
}

export function mergeShared(web: Dated[], tool: Dated[], name: string): Dated[] {
  const out = web.map((d) => ({ ...d }));
  const alone: Dated[] = [];
  for (const t of tool) {
    const same=sharedWindow(out,t);
    if (!same) {
      alone.push(t);
      continue;
    }
    const newer = t.read_at > same.read_at;
    same.reading = {
      ...same.reading,
      used_by: [...new Set([...(same.reading.used_by ?? []), name])],
      ...(newer ? { used_pct: t.reading.used_pct, resets_at: t.reading.resets_at,
        ...(t.reading.product==="Codex CLI" && {via:"Codex CLI" as const}) } : {}),
    };
    if (newer) same.read_at = t.read_at;
  }
  return [...out, ...alone];
}

export type Finished = { resets_at: string; used_pct: number; read_at: string };

/** Windows that are over, newest first, each with the last number seen before its reset. */
export function finished(points: Point[], now: number): Finished[] {
  const windows: Point[] = [];
  for (const p of points) {
    const i = windows.findIndex((w) => sameWindow(w.resets, p.resets));
    if (i < 0) windows.push(p);
    else if (p.at >= windows[i].at) windows[i] = p;
  }
  // a window that was replaced long before its end (a reset card was used) did not let anything expire
  const cut = (w: Point) => points.some((p) => p.at > w.at && p.at < w.resets - TEN_MINUTES && !sameWindow(p.resets, w.resets));
  return windows
    .filter((w) => w.resets <= now && !cut(w))
    .sort((a, b) => b.resets - a.resets)
    .map((w) => ({ resets_at: iso(w.resets), used_pct: round(w.used), read_at: iso(w.at) }));
}
