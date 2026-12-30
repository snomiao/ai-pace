// All clock math uses milliseconds. A point means one percent of the whole
// allowance, including when a short window prevents using the rest.
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const LEAD = 5;
export const MAX_AGE = HOUR / 2;
const pct = n => Math.max(0, Math.min(100, n));
const rounded = n => Math.round(n * 10) / 10;
const rank = { behind: 0, level: 1, ahead: 2, capped: 3, spent: 4, waiting: 5, unknown: 6 };

export function activePlan(announcement, now) {
  const plan = announcement?.plan;
  if (!plan || now - announcement.checked > 10 * 60_000 || !Number.isFinite(announcement.checked)
    || plan.published > now || (plan.by != null && plan.by <= now)) return null;
  return plan;
}

export function earliestPlan(announced,expected,now) {
  if (Number.isFinite(expected) && expected>now && !(announced?.by>now && announced.by<=expected))
    return {by:expected,manual:true};
  return announced;
}

// datetime-local has no zone. Interpret its wall time in the dashboard zone.
export function resetInput(ms,zone) {
  const offset=zone==="JST"?9*HOUR:zone==="UTC"?0:-new Date(ms).getTimezoneOffset()*60000;
  return new Date(ms+offset).toISOString().slice(0,16);
}
export function parseResetInput(value,zone) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const ms=Date.parse(value+(zone==="JST"?"+09:00":zone==="UTC"?"Z":""));
  return Number.isFinite(ms) && resetInput(ms,zone)===value ? ms : null;
}

export const chatBudget = row => ["ChatGPT","Codex CLI","Codex"].includes(row.product)
  && row.kind==="budget" && !row.amount;

export function evaluate(input, now, plan = null) {
  const ended = input.ended || (input.reset != null && input.reset <= now);
  const used = !ended && Number.isFinite(input.used) ? pct(input.used) : null;
  const left = used == null ? null : rounded(100 - used);
  const usable = left == null ? null : Math.min(left, input.capacity ?? left);
  const blocked = left == null ? null : rounded(left - usable);
  const reset = !ended && Number.isFinite(input.reset) ? input.reset : null;
  // Keep the provider's window and observed usage intact. A public plan
  // can shorten the forecast horizon, never extend or restart the window.
  const planBy = chatBudget(input) && plan?.by > now && !ended ? plan.by : null;
  const planned = planBy != null && reset != null && planBy < reset;
  const manual = planBy != null && !!plan.manual;
  const due = planned ? planBy : reset;
  const timed = used != null && input.hours > 0 && reset != null;
  const start = timed ? reset - HOUR * input.hours : null;
  const duration = timed ? due - start : null;
  const position = t => pct((t - start) / duration * 100);
  const even = timed ? position(now) : null;
  const delta = timed ? used - even : null;
  const stale = !!input.stale || !input.read || now - input.read > MAX_AGE;
  const state = used == null ? "unknown"
    : usable <= 0.5 ? (left <= 0.5 ? "spent" : "capped")
    : !timed ? (used === 0 && input.hours > 0 && !reset ? "waiting" : "unknown")
    : delta < -1 ? "behind" : delta >= LEAD ? "ahead" : "level";
  const target = timed ? Math.min(100, even + LEAD) : null;
  const aim = timed ? Math.max(0, Math.min(usable, target - used)) : null;
  const required = usable != null && due ? usable * HOUR / (due - now) : null;

  // Advance the even line with the clock. Freeze forecasts at the observation:
  // otherwise a delayed refresh would look like several hours of inactivity.
  const seen = input.read && Math.min(input.read, now);
  const progress = timed && seen ? position(seen) : 0;
  const canProject = progress >= 3;
  const projected = !canProject ? null : Math.max(blocked, 100 - used * 100 / progress);
  const untilEmpty = rate => rate > 0 && !blocked && usable > 0.5 && seen
    && seen + left * HOUR / rate < due ? seen + left * HOUR / rate : null;
  const runsOut = canProject ? untilEmpty(used * HOUR / (seen - start)) : null;
  const recent = reset && used != null && Number.isFinite(input.recent) && input.recent >= 0 ? input.recent : null;
  const recentLeft = recent != null && seen && canProject
    ? Math.max(blocked, left - recent * (due - seen) / HOUR) : null;

  return {
    ...input, ended, used, left, usable, blocked, reset, start, due, planBy, planned, manual, even, delta, state, stale,
    aim, target, required, projected, runsOut, recent, recentLeft,
    recentOut: recentLeft == null ? null : untilEmpty(recent),
    balance: ended ? null : input.balance,
    amount: ended ? null : input.amount,
    cards: (input.cards ?? []).filter(c => c.count > 0 && (!c.expires || c.expires > now)),
  };
}

// Never add percentages from separate plans. Only expiring budgets compete
// for priority. Old numbers remain visible but cannot drive a recommendation.
export function budgets(rows) {
  return rows.filter(row => row.kind === "budget").sort((a,b) =>
    Number(unreliable(a)) - Number(unreliable(b))
    || rank[a.state] - rank[b.state]
    || (a.due ?? Infinity) - (b.due ?? Infinity)
    || b.usable - a.usable || a.account.localeCompare(b.account));
}

export const unreliable = row => Boolean(row.stale || row.error || row.ended);

// Match a subscription to its own general throttle. A credit grant or a
// model-specific cap must never stand in for the account's five-hour window.
export function fiveHourFor(budget, rows) {
  if (budget.kind !== "budget" || budget.amount) return;
  return rows.find(r => r.kind === "window" && r.hours === 5 && !r.amount
    && r.product === budget.product && r.account === budget.account);
}

// Keep the provider window as the x-axis so an earlier target can be drawn
// alongside its original pace. Neither guide moves measured observations.
// Only actual observations are plotted. Some unused windows start a few
// seconds after the read according to the provider's clock.
export function paceTrace(row) {
  if (row.used == null || row.start == null || !row.read || !(row.due > row.start)
      || (row.read < row.start && row.used !== 0)) return [];
  const points = (row.samples ?? []).filter(([at]) => at >= row.start && at < row.read);
  points.push([row.read,row.used]);
  return points.map(([at,used]) => [Math.max(0,Math.min(1,(at-row.start)/(row.reset-row.start))),used]);
}

export const targetFraction = row => row.planned ? (row.due-row.start)/(row.reset-row.start) : 1;

// Table charts reserve the entire center column for now → effective reset.
// Fit older measurements in the left margin, with a separate path across
// each reset. The provider's later deadline can continue into the right margin.
export function paceSegments(row, now) {
  if (!(row.due>now) || !paceTrace(row).length) return null;
  const period=row.reset-row.start;
  const prior=(row.previous??[]).filter(([t])=>t>=row.start-period && t<=row.start);
  const current=(row.samples??[]).filter(([t])=>t>=row.start && t<row.read && t<=now);
  current.push([Math.min(now,row.read),row.used]);
  const first=prior[0]?.[0]??current[0][0];
  const span=Math.max(now-first,Math.min(period/4,row.due-now));
  const past=points=>points.map(([t,v])=>[1-(now-t)/span,v]);
  const account=t=>pct(100*(t-row.start)/period);
  const forecast=expectedEnd(row,now);
  const projection=[];
  if (!unreliable(row) && row.projected!=null) {
    const end=forecast.end;
    const value=end ? 100 : 100-(forecast.left??row.projected);
    projection.push([0,row.used]);
    if (end && end>now && end<row.due) projection.push([(end-now)/(row.due-now),100]);
    if (!end || end>now) projection.push([1,value]);
  }
  return {previous:past(prior),history:past(current),projection,
    account:[[0,account(now)],[1,account(row.due)]],
    target:row.planned?[[0,row.even],[1,100]]:[],
    later:row.planned?[[0,account(row.due)],[1,100]]:[]};
}

// Only fresh deadlines participate. A forecast never goes into history.
export function resetTimes(rows, finished, now) {
  const next = kind => rows.filter(r => r.kind === kind && !unreliable(r) && r.due > now)
    .sort((a,b) => a.due - b.due)[0];
  return {
    budget: next("budget"), short: next("window"),
    last: finished.filter(r => r.reset > 0 && r.reset <= now).sort((a,b) => b.reset - a.reset)[0]
  };
}

export function countdown(ms) {
  const secs = Math.max(0, Math.ceil(ms / 1000));
  const days = Math.floor(secs / 86400);
  const pair = n => String(Math.floor(n)).padStart(2,"0");
  return (days ? days + "d " : "") + pair(secs / 3600 % 24) + ":" + pair(secs / 60 % 60) + ":" + pair(secs % 60);
}

// Tab titles may appear in OS notifications or browser history. Use just
// the kind of reset and its deadline, never a provider, account or balance.
export function resetTitle(rows, now) {
  let next;
  for (const r of rows) {
    if (r.kind !== "budget" && r.kind !== "window") continue;
    if (r.product === "Claude API" || r.product === "Ant MaaS") continue;
    if (unreliable(r) || !r.read || now - r.read > MAX_AGE || !(r.due > now)) continue;
    if (!next || r.due < next.due) next = r;
  }
  if (!next) return "Usage · ai-pace";
  const label = next.planned ? (next.manual ? "Expected reset" : "Planned reset") : next.kind === "window" ? "Window reset" : "Budget reset";
  return countdown(next.due - now) + " · " + label + " · ai-pace";
}

// Use the last two hours for an imminent run-out and for the final day.
// Otherwise use the current window's average. Forecasts stay anchored to
// the sample time even when the countdown is advancing between reads.
export function expectedEnd(row, now) {
  if (unreliable(row) || row.used == null) return { status:"Unavailable" };
  if (row.state === "spent") return { status:"Used up" };
  if (row.state === "capped" || row.blocked > .05) return { status:"Short cap" };
  if (!row.due || row.projected == null || !row.read) return { status:"Too early" };
  const atRecent = row.recentOut && (row.runsOut || row.state !== "behind");
  const end = atRecent ? row.recentOut : row.runsOut;
  const recent = Boolean(atRecent || (!end && row.recentLeft != null && row.due-now<DAY));
  const speed = recent ? row.recent : row.used * HOUR / (Math.min(now,row.read)-row.start);
  const basis = recent ? "Last 2h" : "Window avg";
  const left = recent ? row.recentLeft : row.projected;
  if (end) return {end, speed, basis, recent};
  return {status:left < .5 ? "At deadline" : "Unused",left,speed,basis,recent};
}

// Selecting a CLI includes the matching account's windows, credits and
// history. A separate CLI row can also exist when no match was found.
export function providerFilter(rows, product) {
  const shared = new Set(rows.filter(r => r.tools?.includes(product)).map(r => r.account));
  return r => !product || r.product === product || shared.has(r.account);
}

export function cardReading(row, now) {
  if (!row.cardSource) return row;
  const { read, error } = row.cardSource;
  return { ...row, read, error, stale: row.stale || !read || now - read > MAX_AGE };
}

export function inventory(rows) {
  const cards = rows.flatMap(row => row.cards.map(card => ({ ...card, row })));
  return cards.sort((a, b) => (a.expires ?? Infinity) - (b.expires ?? Infinity));
}

// The feed formats balances for display. Sort the reported numbers without
// treating a thousands separator or currency symbol as part of the value.
export function balanceValue(text) {
  if (text === "Unlimited") return Infinity;
  const match = text?.match(/^[$¥]?([\d,]+(?:\.\d+)?)(?: credits)?$/);
  return match ? Number(match[1].replaceAll(",","")) : null;
}

const collation = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
// Sort underlying numbers and timestamps. A missing reading is always last.
export function compareValues(a, b, descending = false) {
  if (a === b) return 0;
  if (a == null || b == null) return Number(a == null) - Number(b == null);
  return (descending ? -1 : 1) * (typeof a === "number" ? a - b : collation.compare(a, b));
}

// Page between whole columns beside the pinned account. Reuse the same
// stops going backwards, including when the final page is only a few pixels.
export function columnPage(widths, visible, offset, direction) {
  if (!(visible>0)) return offset;
  let total=0;
  const starts=widths.map(width=>{const left=total; total+=width; return left});
  const last=Math.max(0,total-visible);
  const stops=[0];
  while (stops.at(-1)<last-1) {
    const from=stops.at(-1);
    const edge=from+visible;
    const next=starts.findLast(x=>x>from+1 && x<=edge+1);
    stops.push(Math.min(last,next??edge));
  }
  return direction>0 ? stops.find(x=>x>offset+1)??last : stops.findLast(x=>x<offset-1)??0;
}
