import { DAY, HOUR, MAX_AGE, activePlan, balanceValue, budgets, cardReading, chatBudget, compareValues, countdown,
  columnPage, earliestPlan, parseResetInput, resetInput, targetFraction,
  evaluate, expectedEnd, fiveHourFor, inventory, paceSegments, paceTrace, providerFilter, resetTimes, resetTitle, unreliable } from "./pace.js";

const $ = id => document.getElementById(id);
const views = [...document.querySelectorAll("nav a")];
const layouts = [...document.querySelectorAll("#layout button")];
const hasCards = view => ["budgets","limits","credits"].includes(view);
let snapshot, failure, selected, now, zone, view, product, compare;
let addresses = {};
let clockRows = [];
const compact = matchMedia("(max-width: 880px)");
const estimateKey = "ai-pace.expected-reset";
let override, editing=false, expected;
function readEstimate() {
  try { override = localStorage.getItem(estimateKey); } catch { override = null; }
}
readEstimate();
function setEstimate(ms) {
  override=String(ms);
  try { localStorage.setItem(estimateKey,override); } catch { /* keep this tab's setting */ }
  editing=false;
  $("expected-reset").setCustomValidity("");
  draw();
}
function estimateControls(rows) {
  const budgets=rows.filter(chatBudget);
  $("estimate").hidden=view!=="budgets" || !budgets.length;
  const input=$("expected-reset");
  if ((!editing && document.activeElement!==input) || input.dataset.zone!==zone) {
    input.value=expected>now ? resetInput(expected,zone) : "";
    input.dataset.zone=zone;
    input.setCustomValidity("");
    editing=false;
  }
  $("estimate-zone").textContent=zone==="local"?Intl.DateTimeFormat().resolvedOptions().timeZone:zone;
  const applied=budgets.filter(r=>r.manual && r.planned).length;
  $("estimate-status").textContent=applied ?
    "Amber line for "+count(applied,"budget")+" · Edits stay in this browser" :
    expected>now ? "An earlier deadline takes priority. Edits stay in this browser." :
    "Enter an earlier target for this browser. Five-hour resets stay unchanged.";
}
$("expected-reset").oninput=event=>{editing=true;event.target.setCustomValidity("");};
$("estimate").onsubmit=event=>{
  event.preventDefault();
  const input=$("expected-reset");
  const ms=parseResetInput(input.value,zone);
  if (!ms || ms<=Date.now()) {
    input.setCustomValidity("Choose a future date and time in the selected time zone.");
    input.reportValidity();
    return;
  }
  setEstimate(ms);
};
$("clear-estimate").onclick=()=>setEstimate(0);
window.addEventListener("storage",event=>{
  if (event.key===estimateKey || event.key===null) { readEstimate(); draw(); }
});
function el(tag, cls, ...children) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...children.flat().filter(x => x != null && x !== false));
  return node;
}
const div = (cls, ...children) => el("div", cls, ...children);
const span = (text, cls) => el("span", cls, text);
const note = text => el("p", "note", text);
const empty = text => div("empty panel", text);
const n = (value, places = 1) => value.toLocaleString(undefined, { maximumFractionDigits: places });
const pct = value => value == null ? "—" : n(value) + "%";
const points = value => n(value) + (value === 1 ? " pt" : " pts");
const rate = value => value == null ? "—" : (value > 0 && value < .01 ? "<0.01" : n(value, 2)) + " pts/h";
const units = (r,value) => r.amount.unit === "Credits" ? n(value,2)+" Credits"
  : value.toLocaleString(undefined, { style: "currency", currency: "USD" });
const amount = (row, value) => row.amount && value != null ? units(row,row.amount.limit * value / 100) : pct(value);
const left = r => r.amount ? units(r,r.amount.limit - r.amount.used) : pct(r.left);
const grant = row => row?.product === "Claude API" || row?.product === "Ant MaaS";
const antSignedOut = r => r.product === "Ant MaaS" && r.error === "Signed out";
function antLogin() {
  const link = el("a","ant-login","Sign in with Alipay ↗");
  link.href = "https://maas.antdigital.com/";
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}
function antEntry(r) {
  return div("entry ant-entry",div("line",identity(r,"DeepSeek credits"),el("strong","warning","Signed out")),
    div("fine",span("Scan the Alipay QR code in your default Chrome profile."),antLogin()));
}
const apiScope = "API or Agent SDK only. Unavailable in Claude Code.";
const count = (size, name) => size + " " + name + (size === 1 ? "" : "s");
const age = time => !time ? "Never read" : now - time < 60_000 ? "Just read" : "Read " + duration(now - time) + " ago";
function duration(ms) {
  const mins = Math.max(0, Math.floor(ms / 60000)), hours = Math.floor(mins / 60);
  if (mins < 1) return "<1m";
  if (hours < 1) return mins + "m";
  if (hours < 48) return hours + "h" + (mins % 60 ? " " + mins % 60 + "m" : "");
  return Math.floor(hours / 24) + "d" + (hours % 24 ? " " + hours % 24 + "h" : "");
}

function date(ms, format = "date") {
  if (!ms) return "—";
  return new Date(ms).toLocaleString(undefined, {
    timeZone: zone === "local" ? undefined : zone === "JST" ? "Asia/Tokyo" : "UTC",
    ...(format !== "clock" ? { month: "short", day: "numeric" } : {}),
    ...(format !== "day" ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } : {}),
    ...(format === "full" ? { year: "numeric", second: "2-digit", timeZoneName: "short" } : {})
  });
}

function stamp(ms, text) {
  if (!ms) return span(text || "—");
  const time = el("time", "", text ?? date(ms));
  time.dateTime = new Date(ms).toISOString();
  time.title = date(ms, "full");
  return time;
}

function running(until, kind = "reset") {
  if (!until) return span("—","muted");
  const elapsed = kind === "empty" && until <= now;
  const timer = stamp(until,elapsed ? "May be empty" : countdown(until-now));
  timer.className = "running " + kind;
  timer.dataset.tick = kind;
  timer.setAttribute("role","timer");
  timer.translate = elapsed;
  return timer;
}
function forecastCell(r) {
  const f = expectedEnd(r,now);
  const headline = f.end ? running(f.end,"empty") : f.status === "Unused" ? amount(r,f.left)+" unused" : f.status;
  return div("estimate",headline, f.end && div("sub",stamp(f.end)),
    f.basis && div("muted sub",f.basis+" · ",span(rate(f.speed))));
}

function readTime(r) {
  const warning = r.error || (r.stale && r.read ? "Old reading" : "");
  return span([warning ? warning + " · " : "", stamp(r.read, age(r.read))], warning ? "warning" : "muted");
}
function readCell(r) {
  const warning = r.error || (r.stale && r.read && "Old reading");
  return div("last-read",warning && div("warning",warning), r.via && div("ok sub",r.via),
    r.read ? stamp(r.read,now - r.read < 60_000 ? "Just now" : duration(now-r.read)+" ago") : "Never");
}

function route(changes = {}) {
  const url = new URL(location.pathname, location.origin);
  const state = { view, provider: product, tz: zone, compare, ...changes };
  if (state.view !== "budgets") url.searchParams.set("view", state.view);
  if (state.provider) url.searchParams.set("provider", state.provider);
  if (state.tz !== "local") url.searchParams.set("tz", state.tz);
  if (hasCards(state.view) && !state.compare) url.searchParams.set("layout", "cards");
  if (state.view === view && (!hasCards(state.view) || state.compare)) {
    const current = new URLSearchParams(location.search);
    const sort = "sort" in changes ? changes.sort : current.get("sort");
    if (sort && /^[a-z]+$/.test(sort)) {
      url.searchParams.set("sort", sort);
      if (changes.descending ?? (current.get("order") === "desc")) url.searchParams.set("order", "desc");
    }
  }
  return url;
}
function link(text, to, cls) {
  const a = el("a", cls, text);
  a.href = route({ view: to });
  a.dataset.view = to;
  return a;
}
function navigate(url, keepSelection = false) {
  if (location.href !== url.href) history.pushState(null, "", url);
  if (!keepSelection) selected = null;
  draw();
}
function controls() {
  const params = new URLSearchParams(location.search);
  view = views.find(item => item.dataset.view === params.get("view"))?.dataset.view ?? "budgets";
  compare = !hasCards(view) || params.get("layout") !== "cards";
  $("layout").hidden = !hasCards(view);
  for (const button of layouts) button.setAttribute("aria-pressed", String((button.dataset.layout === "table") === compare));
  document.body.classList.toggle("tabular",compare);
  zone = ["UTC", "JST"].includes(params.get("tz")) ? params.get("tz") : "local";
  $("zone").value = zone;
  const providers = [...new Set([...snapshot.rows, ...snapshot.finished, ...snapshot.sources]
    .flatMap(r => [r.product, ...(r.tools ?? [])]))].sort();
  product = providers.includes(params.get("provider")) ? params.get("provider") : "";
  const select = $("product");
  if (select.dataset.items !== providers.join(",")) {
    select.replaceChildren(new Option("All providers", ""), ...providers.map(p => new Option(p, p)));
    select.dataset.items = providers.join(",");
  }
  select.hidden = providers.length < 2;
  select.value = product;
  for (const item of views) {
    item.href = route({ view: item.dataset.view });
    if (item.dataset.view === view) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  }
}

// A small, consistent set of line icons. No remote requests or external fonts.
function svgNode(tag, attrs) {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k,v] of Object.entries(attrs)) e.setAttribute(k,v);
  return e;
}
function mark(product) {
  const svg = svgNode("svg", { viewBox: "0 0 24 24", "aria-hidden": true });
  const paths = {
    Claude: "M12 2v20M2 12h20M7 3.34l10 17.32M3.34 7l17.32 10M3.34 17L20.66 7M7 20.66L17 3.34",
    ChatGPT: "M12 3a5 5 0 0 1 8 4l-8 5-4-2.5V5a5 5 0 0 1 4-2zM20 7a5 5 0 0 1 0 9l-8-4.5M20 16a5 5 0 0 1-8 5v-9M12 21a5 5 0 0 1-8-5l8-4M4 16a5 5 0 0 1 0-9l8 5M4 7a5 5 0 0 1 4-4",
    Gemini: "M12 2C11 8 8 11 2 12c6 1 9 4 10 10 1-6 4-9 10-10-6-1-9-4-10-10Z",
    Grok: "M16 4a9 9 0 0 0-12 12M8 20A9 9 0 0 0 20 8M3 21 21 3M21 3l-6 10-4 1",
  };
  const key = product.split(" ")[0];
  const box = span("", "mark " + key);
  if (!Object.hasOwn(paths, key)) box.textContent = product.slice(0,1);
  else {
    svg.append(svgNode("path", { d: paths[key] }));
    box.append(svg);
  }
  return box;
}
// Keep the slot for grouping. Resolve its owner-only label at render time.
function providerName(row) {
  if (row.product==="Gemini") return "Gemini web";
  return row.model ? row.product+" · "+row.model : row.product;
}
function accountName(row) {
  const email = addresses[row.slot]?.email;
  return email ? email + " · " + providerName(row) : row.account;
}
function accountLabel(row) {
  const address = addresses[row.slot];
  const name = el("bdi", address ? "mail" : "");
  name.translate = false;
  if (!address) {
    name.textContent = row.account;
    return name;
  }
  const at = address.email.indexOf("@");
  const domain=span(address.email.slice(at),"mail-domain");
  name.append(address.email.slice(0, at), el("wbr"), domain);
  if (address.profile) {
    domain.append(el("sup", "", "*"));
    name.title = "Chrome profile email. The service login may differ.";
  }
  return name;
}
function inlineAccount(row) {
  const name = accountLabel(row);
  return addresses[row.slot] ? span([providerName(row), " · ", name]) : name;
}
function identity(row, detail) {
  const provider = addresses[row.slot] && span(providerName(row), "provider");
  if (provider) provider.translate = false;
  return div("identity", mark(row.product), div("", div("account", accountLabel(row)),
    (provider || detail) && div("muted sub", provider, provider && detail && " · ", detail)));
}
function label(row) {
  return [row.label, ...(row.fiveHourDisabled ? ["5h disabled"] : []), ...row.tools.map(t=>t.replaceAll(" ","\u00a0")), ...(row.product === "Claude API" ? [apiScope] : [])].join(" · ");
}

function status(r) {
  if (r.ended) return "Awaiting reset data";
  if (r.error || r.stale) return r.used == null ? "No reading" : "Last known";
  if (r.state === "behind") return points(-r.delta) + " behind";
  if (r.state === "ahead") return points(r.delta) + " ahead";
  return { level: "On pace", spent: "Used up", capped: "At short cap",
    waiting: "Starts on use", unknown: r.used == null ? "Not read" : "No pace data" }[r.state];
}

function usageRail(r) {
  const rail = div("rail", span("", "fill"), r.blocked > 0 && span("", "blocked"), r.even != null && span("", "tick"));
  rail.setAttribute("role", "meter");
  rail.setAttribute("aria-label", accountName(r) + " " + r.label + " used");
  rail.setAttribute("aria-valuenow", r.used);
  rail.setAttribute("aria-valuemin", "0");
  rail.setAttribute("aria-valuemax", "100");
  rail.style.setProperty("--used", r.used + "%");
  rail.style.setProperty("--even", (r.even ?? 0) + "%");
  rail.style.setProperty("--blocked", r.blocked + "%");
  return rail;
}
function usedCell(r) {
  if (r.used == null) return "—";
  return div("used-cell " + (unreliable(r) ? "old" : r.state), pct(r.used), usageRail(r));
}
function meter(r) {
  if (r.used == null) return note(r.ended ? "The period ended. Waiting for the next reading." : "No percentage reported.");
  return div("scale", usageRail(r), div("scale-values",
    span([el("strong", "", pct(r.used)), " used"]),
    r.even != null && span("Even " + pct(r.even)),
    span(left(r) + " left")));
}
function shortSummary(r) {
  if (unreliable(r)) return span("5h · " + (r.ended ? "Reset pending" : "Check reading"),"warning sub");
  if (r.even == null) return span(r.used == null ? "5h · "+status(r) : "5h "+pct(r.used)+" · No pace","muted sub");
  return div("short-summary",span("5h " + pct(r.used),"short-key"),span(pct(r.even) + " even","muted"));
}

function shortTrace(plot, r, left, width, y) {
  if (!r || unreliable(r)) return;
  const points = paceTrace(r).map(([progress,used]) => [left + width * progress, y(used)]);
  if (!points.length) return;
  const [x,cy] = points.at(-1);
  plot.append(svgNode("polyline",{class:"short-trace",points:points.join(" ")}),
    svgNode("rect",{class:"short-point",x:x-3,y:cy-3,width:6,height:6,transform:"rotate(45 "+x+" "+cy+")"}));
}

function expectedGuide(plot,r,left,width,bottom,top) {
  if (!r.planned) return;
  const end=left+width*targetFraction(r);
  plot.append(svgNode("path",{class:"expected-guide",d:`M${left} ${bottom} L${end} ${top} V${bottom}`}),
    svgNode("circle",{class:"expected-end",cx:end,cy:top,r:2.6}));
}

// The projection is for the budget alone. A five-hour trace uses its
// own elapsed fraction on the same 0–100% grid.
function chart(r, five) {
  const points = paceTrace(r);
  if (unreliable(r) || !points.length) return null;
  const x = t => 9 + (t - r.start) / (r.reset - r.start) * 288;
  const y = value => 124 - value * 1.12;
  const plot = svgNode("svg", { class: "plot", viewBox: "0 0 306 136", role:"img","aria-label":plotLabel(r,five) });
  const line = (x1,y1,x2,y2,cls) => plot.append(svgNode("line", {x1,y1,x2,y2,class:cls}));
  for (let i = 0; i <= 4; i++) {
    const cx = 9 + 72 * i;
    line(cx,12,cx,124,"gridline");
    line(9,y(25*i),297,y(25*i),"gridline");
  }
  if (r.blocked > 0) plot.append(svgNode("rect", { x: 9, y: 12, width: 288, height: 1.12 * r.blocked, class: "ceiling" }));
  const seen = Math.min(now, r.read);
  const px = x(Math.max(seen,r.start)), py = y(r.used);
  const observed=points.map(([p,v])=>[9+288*p,y(v)]);
  const forecast=paceSegments(r,now)?.projection??[];
  if (forecast.length>1) {
    const projected=forecast.map(([t,v],i)=>[i===0?px:x(now+t*(r.due-now)),y(v)]);
    const area=[[observed[0][0],124],...observed,...projected.slice(1),[x(r.due),124]];
    plot.append(svgNode("polygon",{points:area.join(" "),class:"area"}),
      svgNode("polyline",{points:projected.join(" "),fill:"none",class:"projected"}));
  }
  line(9,124,297,12,"diagonal");
  expectedGuide(plot,r,9,288,124,12);
  line(px,12,px,124,"now-line");
  plot.append(svgNode("polyline",{class:"observed",fill:"none",points:observed.join(" ")}));
  plot.append(svgNode("circle", {cx: px, cy: py, r: 4.5, class:"sample"}));
  shortTrace(plot,five,9,288,y);
  return div("chart"+(r.planned?" with-target":""), div("legend", span(r.planned?"Account":"Even", "even-key"),
    r.planned && span(r.manual?"Expected":"Tibo","expected-key"),span("Budget", "read-key"),
    forecast.length>1 && span("Forecast", "forecast-key")),
    plot, five ? div("axis",span("Start"),span("50% elapsed"),span("Reset"))
      : div("axis", span(date(r.start,"day")), span(date(r.reset,"day"))));
}

function facts(entries) {
  return el("dl", "facts", entries.filter(Boolean).map(([name, value]) =>
    div("", el("dt", "", name), el("dd", "", value))));
}
function outcome(row, recent = expectedEnd(row,now).recent) {
  const out = recent ? row.recentOut : row.runsOut;
  if (out) return out <= now ? "May be empty now" : "Empty by " + date(out);
  const value = recent ? row.recentLeft : row.projected;
  if (value == null) return "No forecast yet";
  return amount(row, value) + (row.planned ? (row.manual?" left at estimate":" left at plan time") : " left at reset");
}
function preview(row) {
  if (unreliable(row)) return null;
  if (row.blocked > .05) return span(usable(row) + " usable", "warning");
  if (row.projected == null || row.state === "spent") return null;
  const forecast=expectedEnd(row,now);
  if (forecast.end) return span(outcome(row), "projection");
  return span("Est. " + amount(row,forecast.left) + " unused", "projection");
}
function usable(row) {
  return row.amount ? units(row,row.amount.usable) : pct(row.usable);
}
function guidance(row) {
  if (row.ended) return "Waiting for a reading in the new period.";
  if (unreliable(row)) return "This reading may be out of date. Check the source before acting on it.";
  if (row.state === "waiting") return "The clock starts with the first use.";
  if (row.state === "unknown") return "A forecast needs usage, a window length and a reset time.";
  if (row.state === "spent") return "This allowance is used up. Wait for the next reset.";
  if (row.state === "capped") return "A shorter limit blocks the remaining balance until reset.";
  if (row.blocked > .05) return "Short limits leave at most " + usable(row) + " usable. " +
    amount(row,row.blocked) + " is already out of reach.";
  const forecast=expectedEnd(row,now);
  if (row.state === "ahead" && forecast.end) return (forecast.recent?"At the recent pace":"At the window average")+
    ", the budget runs out "+duration(row.due - forecast.end) +
    (row.planned ? (row.manual?" before your estimate.":" before the planned reset.") : " before reset.");
  if (row.aim > .05) return "Use another " + (row.amount ? amount(row,row.aim) : points(row.aim)) +
    " to reach the current target of " + pct(row.target) + ".";
  return "Usage is ahead of the even line. Check the remaining time before using more.";
}

function outlook(row, rows) {
  const five = fiveHourFor(row,rows);
  const caps = rows.filter(s => s.account === row.account && ["part","window"].includes(s.kind)
    && (Boolean(row.amount) === Boolean(s.amount)));
  const reliable = !unreliable(row);
  const forecast=expectedEnd(row,now);
  const summary = row.used == null ? "No reading" : !reliable ? "Last known usage"
    : row.state === "capped" ? left(row) + " out of reach"
    : row.state === "spent" ? "Used up" : row.blocked>.05 ? usable(row)+" usable" : outcome(row);
  const cards = inventory(rows.filter(r => r.account === row.account).map(r => cardReading(r, now)));
  return el("aside", "outlook panel " + row.state,
    div("eyebrow", "Budget outlook"),
    identity(row,label(row)),
    el("h2","",summary),
    div("row-timers",div("",div("muted sub",grant(row)?"Gift expiry":row.planned?(row.manual?"Estimate in":"Plan by"):"Reset in"),running(row.due)),
      div("",div("muted sub","Expected end"),forecastCell(row))),
    chart(row,five),
    five && div("line short-detail",shortSummary(five),five.due && !unreliable(five) && running(five.due)),
    el("p","advice",guidance(row)),
    row.product === "ChatGPT" && note("Chat, Codex and agent work share this budget."),
    facts([
      ["Last read", stamp(row.read)],
      [grant(row) ? "Shown expiry" : "Provider reset", stamp(row.reset)],
      row.planBy && [row.manual?"Expected reset":"Tibo plan by", stamp(row.planBy)],
      row.amount && ["Allowance", units(row,row.amount.limit)],
      row.usable != null && ["Usable before reset", usable(row)],
      reliable && row.required != null && ["Needed to use it", rate(row.required)],
      reliable && ["Last 2 hours", rate(row.recent)],
      reliable && row.recentLeft != null && forecast.basis &&
        [forecast.recent ? "At window average" : "At recent pace", outcome(row, !forecast.recent)]
    ]),
    caps.length > 0 && div("related", link("Related limits →", "limits"),
      facts(caps.map(r => [r.label, unreliable(r) ? readTime(r) : r.used == null ? "Not read" : pct(r.left) + " left"]))),
    cards.length > 0 && div("related",link("Reset cards →","credits"), ...cards.map(c =>
      div("card-note", c.name + " × " + c.count, span(c.expires ? "Expires " + date(c.expires) : "No expiry reported"),
        readTime(c.row)))),
    row.cardStatus === "unread" && note("Reset cards could not be read."));
}

function budgetRow(r, active, rows) {
  const expanded = active && (!compact.matches || selected === r.id);
  const urgent = !unreliable(r) && r.state === "behind" && r.due - now < DAY;
  const button = el("button", "budget " + r.state + (expanded ? " active" : "") + (unreliable(r) ? " old" : ""),
    div("line", identity(r, label(r)), span(status(r), "status"),
      div("deadline", r.due ? [span(duration(r.due - now) + (r.planned ? (r.manual?" to estimate":" to plan") : " left"), urgent ? "warning" : ""), stamp(r.due)] : "No reset time")),
    meter(r),
    div("fine", readTime(r), preview(r),
      span(expanded && compact.matches ? "Close ↑" : "Outlook " + (compact.matches ? "↓" : "→"), "action")));
  button.id = "budget-" + r.id;
  button.type = "button";
  button.setAttribute(compact.matches ? "aria-expanded" : "aria-pressed", String(expanded));
  button.addEventListener("click", () => {
    selected = compact.matches && selected === r.id ? null : r.id;
    draw();
    const updated = $(button.id);
    const rect = updated.getBoundingClientRect();
    if (rect.top < 0 || (compact.matches && selected && rect.bottom > innerHeight * .6)) {
      updated.scrollIntoView({ block: "start" });
    }
  });
  return el("li", "", button, expanded && compact.matches && outlook(r, rows));
}

function deadlineCell(r, five) {
  return div("deadline-cell" + (unreliable(r) ? " old" : ""), running(r.due),
    r.planned && div("plan-by sub",r.manual?"Expected ":"Tibo by ",stamp(r.planBy)),
    r.reset && div("muted sub", r.planned && "Account ", stamp(r.reset)),
    r.planBy && !r.planned && !r.manual && div("plan-by sub","Tibo by ",stamp(r.planBy)),
    five?.due && !unreliable(five) && div("short-reset sub","5h · ",running(five.due)));
}
function plotLabel(r,five) {
  const describe = row => row.label+" · "+pct(row.used)+" used · "+pct(row.even)+" even · "+
    (row.planned ? (row.manual?"Expected ":"Tibo plan ")+date(row.due,"full")+" · " : "")+
    "Reset "+date(row.reset,"full")+(unreliable(row) ? " · Last known" : "");
  return describe(r) + (five && !unreliable(five) && five.even != null ? "\n" + describe(five) : "");
}
function pacePlot(r, five) {
  const points = paceTrace(r);
  if (!points.length) return "—";
  const windowMs = r.reset - r.start;
  const previous = (r.previous || []).filter(([at]) => at >= r.start - windowMs && at <= r.start);
  const edge = previous.length ? 36 : 4;
  const x = fraction => edge + (100 - edge) * fraction;
  const y = used => 31 - .27 * used;
  const label = (previous.length ? "Muted previous window. " : "") + plotLabel(r,five);
  const plot = svgNode("svg",{class:"pace-plot",viewBox:"0 0 104 35",role:"img","aria-label":label});
  const title = svgNode("title",{});
  title.textContent = label;
  plot.append(title);
  const pace = (left,right,opacity) => svgNode("path",{
    d:"M"+left+" 31 L"+right+" 4 V31",fill:"none",stroke:"var(--muted)",
    "stroke-dasharray":"3 2","stroke-width":1.5,opacity});
  if (previous.length) {
    plot.append(pace(4,edge,.5));
    const past = previous.map(([at,value]) => (edge - 32 * (r.start-at)/windowMs)+","+y(value));
    // No extrapolation to 100%. Only mark a drop for a confirmed new window.
    const last = previous.at(-1);
    if (points[0][1] < last[1]) past.push(edge+","+y(last[1]),edge+",31");
    plot.append(svgNode("polyline",{points:past.join(" "),fill:"none",stroke:"var(--mint)",
      "stroke-width":1.6,opacity:.5}));
  }
  plot.append(pace(edge,100,1));
  expectedGuide(plot,r,edge,100-edge,31,4);
  const color = unreliable(r) ? "var(--muted)" : "var(--mint)";
  plot.append(svgNode("polyline",{points:points.map(([fraction,value]) => x(fraction)+","+y(value)).join(" "),
    stroke:color,fill:"none","stroke-width":2,"stroke-linejoin":"round"}),
    svgNode("circle",{cx:x(points.at(-1)[0]),cy:y(r.used),r:2.7,fill:color}));
  shortTrace(plot,five,edge,100-edge,y);
  return plot;
}
// Keep the forecast sharp. The two surrounding SVGs are decorative and
// never intercept table clicks or move with the sticky account label.
function paceBand(r,five) {
  const main=paceSegments(r,now);
  if (!main) return "—";
  const short=five && !unreliable(five) && paceSegments(five,now);
  const layer=cls=>svgNode("svg",{class:cls,viewBox:"0 0 224 60",preserveAspectRatio:"none","aria-hidden":true});
  const history=layer("pace-wing pace-history"),focus=layer("pace-focus"),later=layer("pace-wing pace-later");
  const y=value=>54-.48*value;
  const x=t=>4+216*t;
  const line=(plot,points,cls)=>{
    if (points.length<2) return;
    plot.append(svgNode("polyline",{class:cls,points:points.map(([t,v])=>
      [(plot===focus?x(t):224*t).toFixed(2),y(v).toFixed(2)]).join(" ")}));
  };
  for (const v of [0,50,100]) line(focus,[[0,v],[1,v]],"gridline");
  for (const t of [0,.5,1]) line(focus,[[t,0],[t,100]],t===.5?"gridline":"band-edge");
  if (r.blocked>0) focus.append(svgNode("rect",{x:4,y:6,width:216,height:r.blocked*.48,class:"ceiling"}));
  line(focus,main.account,"diagonal");
  if (main.target.length) {
    line(focus,main.target,"expected-guide");
    focus.append(svgNode("circle",{cx:220,cy:6,r:3,class:"expected-end"}));
    line(later,main.later,"diagonal");
    line(later,[[.998,100],[.998,0]],"band-edge");
  }
  function series(data,row,small) {
    const cls=small?"band-short":unreliable(row)?"band-stale":"band-budget";
    line(history,data.previous,cls+" band-past");
    line(history,data.history,cls+" band-observed");
    if (small) line(focus,data.account,"short-even");
    line(focus,data.projection,cls+" band-projection");
    const cy=y(row.used);
    focus.append(small ? svgNode("rect",{x:1,y:cy-3,width:6,height:6,class:"short-point",
      transform:"rotate(45 4 "+cy+")"}) : svgNode("circle",{cx:4,cy,r:3.7,class:cls+" band-now"}));
  }
  series(main,r,false);
  if (short) series(short,five,true);
  const band=div("pace-band",history,focus,main.later.length>0 && later);
  band.setAttribute("role","img");
  band.title="Now → "+(r.planned?"earlier reset":"reset")+" · "+plotLabel(r,five);
  band.setAttribute("aria-label",band.title);
  return band;
}

function comparison(list,rows) {
  const columns = [
    ["budget", "Budget", r => accountName(r) + " " + r.label], ["used", "Used", r => r.used],
    ["pace", "Pace · Now → reset", r => r.due], ["reset", "Reset / expiry", r => r.due],
    ["expected", "Expected end", r => expectedEnd(r,now).end],
    ["even", "Even", r => r.even], ["left", "Left", r => r.left],
    ["usable", "Usable", r => r.usable], ["needed", "Needed", r => unreliable(r) ? null : r.required],
    ["recent", "Last 2h", r => unreliable(r) ? null : r.recent],
    ["outlook", "Outlook", r => unreliable(r) ? null : r.delta],
    ["read", "Read", r => r.read]
  ];
  function cells(r) {
    const reliable = !unreliable(r);
    const five = fiveHourFor(r,rows);
    const show = (value, cash) => r.amount && value != null ? div("",pct(value),div("muted sub",cash)) : pct(value);
    return [identity(r, r.product === "Claude API" ? "Gift · API / Agent SDK only" : label(r)),
      usedCell(r),div("pace-cell",paceBand(r,five),five && shortSummary(five)),
      deadlineCell(r,five),forecastCell(r),pct(r.even), show(r.left, left(r)), show(r.usable, usable(r)),
      reliable ? rate(r.required) : "—", reliable ? rate(r.recent) : "—",
      div(reliable ? r.state : "old", span(status(r), "status")), readCell(r)];
  }
  return div("comparison", table("Budget comparison", columns, list, cells),
    list.some(r=>r.product==="Claude API") && note("Claude Console gifts are for the API or Agent SDK only. Claude Code cannot use them."),
    note("History extends left behind the account. Dots forecast use from now to reset. Mint shows the budget and purple the 5h limit, each on its own clock. Gray marks even pace to the account reset. Amber marks an earlier deadline."));
}

function overview(rows) {
  const list = budgets(rows);
  const pending = rows.find(antSignedOut);
  if (pending && !list.length) {
    heading("Ant MaaS", "Grant amounts and expiry dates are unavailable until sign-in.");
    return div("panel",antEntry(pending));
  }
  const fresh = list.filter(r => !unreliable(r));
  const behind = fresh.filter(r => r.state === "behind");
  const first = behind[0];
  const unassessed = list.length - fresh.filter(r => r.even != null).length;
  const blocked = fresh.filter(r => r.blocked > .05);
  const active = list.find(r => r.id === selected) ?? list[0];
  const title = first ? count(behind.length,"budget") + " behind pace"
    : !list.length ? "No budget readings"
    : blocked.length ? count(blocked.length,"budget") + " limited by caps"
    : unassessed === list.length ? "Waiting for pace data"
    : "No measured budget is behind";
  const blurb = first ? [inlineAccount(first), (first.planned ? (first.manual?" has an estimated reset in ":" has a planned reset within ") : grant(first) ? " gift expires in " : " resets in ") + duration(first.due - now) + ". " +
    (first.amount ? "Up to " + usable(first) + " remains usable in " + first.label + "." :
      "Up to " + usable(first) + " of the " + first.label.toLowerCase() + " is still usable.")]
    : blocked.length ? "Short windows put some remaining capacity out of reach."
    : !list.length ? "Check Limits and Credits for other readings."
    : unassessed ? "Pace is unavailable for " + count(unassessed, "budget") + "."
    : "Use the outlook to check for budgets that may run out early.";
  heading(title, blurb);
  if (!list.length) return empty("No budget readings for this selection.");
  if (compare) return comparison(list,rows);
  const legend = div("key", span("Used", "used-key"), span("Even pace", "tick-key"), span("Out of reach", "blocked-key"));
  return div("columns",
    div("panel board", div("board-head", el("h2", "", "Budgets ", span(list.length, "muted")), legend),
      el("ol", "", list.map(r => budgetRow(r, r.id === active.id, rows)))),
    !compact.matches && outlook(active, rows));
}
function section(name, children, message) {
  return el("section", "panel", el("h2","board-head",name), children.length
    ? el("ul", "entries", children.map(child => el("li", "", child)))
    : div("empty", message));
}
function limits(rows) {
  heading("Short windows & model caps", "These limits control access within a budget. They don’t add to the amount that can expire.");
  const availability = r => unreliable(r) ? "Check reading" : r.state === "waiting" ? "Starts on use"
    : r.used == null ? "Not read" : r.usable <= .5 ? "At limit" : "Available";
  const list = rows.filter(r=>["window","part"].includes(r.kind)).sort((a,b)=>(a.reset??Infinity)-(b.reset??Infinity));
  if (compare) {
    if (!list.length) return empty("No short windows or model caps reported.");
    return div("comparison limits-table", table("Limits", [
      ["account","Account",accountName],["used","Used",r=>r.used],["pace","Pace · Now → reset",r=>r.due],
      ["even","Even",r=>r.even],["reset","Reset",r=>r.due],
      ["limit","Limit",r=>r.label],["left","Left",r=>r.left],["expected","Expected end",r=>expectedEnd(r,now).end],
      ["status","Status",availability],["read","Read",r=>r.read]
    ],list,r=>[identity(r,r.kind==="window"?"Short window":"Model cap"),usedCell(r),paceBand(r),pct(r.even),deadlineCell(r),
      div("",label(r),r.kind==="part" && r.hours && div("muted sub",duration(r.hours*HOUR))),
      left(r),forecastCell(r),span(availability(r),unreliable(r)||r.used==null||r.usable<=.5?"warning":"ok"),readCell(r)]));
  }
  const group = (kind, name) => section(name, list.filter(r => r.kind === kind).map(r =>
      div("limit " + kind + (unreliable(r) ? " old" : ""), div("line", identity(r, label(r)),
        span(availability(r),"status")),
        meter(r), r.even != null && pacePlot(r), r.due && div("row-timers",
          div("",div("muted sub","Reset in"),running(r.due),div("muted sub",stamp(r.reset))),
          div("",div("muted sub","Expected end"),forecastCell(r))),
        div("fine",readTime(r)),
        r.kind === "part" && r.hours && note("Model limit over " + duration(r.hours * HOUR) + "."))),
    "No " + name.toLowerCase() + " reported.");
  return div("split", group("window","Short windows"),group("part","Model caps"));
}

function entry(row, detail, value, extra) {
  return div("entry", div("line", identity(row,detail), el("strong", "", value)), div("fine",readTime(row),extra));
}
function credits(rows) {
  const eligible = rows.filter(r => r.cardStatus).map(r => cardReading(r, now));
  const cards = inventory(eligible);
  const balances = rows.filter(r => r.kind === "balance");
  const missing = rows.filter(r => r.billingOut || (r.product==="Claude API" && r.kind==="none"));
  heading("Credits & reset cards", "Balances are separate from recurring allowances. Reset cards are shown for reference only.");
  const otherCards = eligible.filter(r => !r.cards.length || r.cardStatus === "unread");
  if (compare) {
    const list = [
      ...balances.map(row=>({row,type:row.label,balance:row.balance,expires:row.reset,
        detail:row.product==="Claude API" ? apiScope : !row.balance ? "Not reported" : ""})),
      ...rows.filter(antSignedOut).map(row=>({row,type:"DeepSeek credits",detail:"Signed out"})),
      ...missing.map(row=>({row,type:"API balance",
        detail:row.billingOut || row.error==="Signed out" ? "Signed out" : "Unavailable"})),
      ...cards.map(({row,name,count,expires})=>({row,type:name,count,expires,detail:"Reset card"})),
      ...otherCards.map(row=>{
        const unread = row.cardStatus==="unread" || unreliable(row);
        return {row,type:"Reset cards",count:unread?null:0,detail:unread?"Inventory unavailable":"None available"};
      })
    ];
    if (!list.length) return empty("No balances or reset cards reported.");
    return div("comparison credits-table",table("Credits and reset cards",[
      ["account","Account",item=>accountName(item.row)],["balance","Balance",item=>balanceValue(item.balance)],
      ["cards","Cards",item=>item.count],["type","Type",item=>item.type],
      ["expires","Expiry",item=>item.expires],["details","Details",item=>item.detail || null],
      ["read","Read",item=>item.row.read]
    ],list,({row,type,balance,count,expires,detail})=>[
      identity(row),balance??"—",count??"—",type,
      span(stamp(expires),expires && expires-now<DAY?"warning":""),
      antSignedOut(row) ? div("sign-in",span("Signed out","warning"),antLogin(),
        div("sub muted","Scan the QR code in your default Chrome profile.")) : detail||"—",
      readCell(row)
    ]));
  }
  const items = cards.map(({name, count, expires, row}) => entry(row, name, "× " + count,
    expires ? span("Expires " + date(expires), expires - now < DAY ? "warning" : "") : "No expiry reported"));
  for (const r of otherCards) {
    const unread = r.cardStatus === "unread" || unreliable(r);
    items.push(entry(r, r.label, unread ? "Not read" : "None", unread ? "Inventory unavailable" : ""));
  }
  return div("split",
    section("Credit balances", [...rows.filter(antSignedOut).map(antEntry),
      ...balances.map(r => entry(r,r.label,r.balance ?? "Not reported",
      r.product==="Claude API" ? apiScope : r.reset ? stamp(r.reset,"Next expiry " + date(r.reset)) : "No expiry reported")),
      ...missing.map(r=>entry(r,"API balance",r.billingOut || r.error==="Signed out"?"Signed out":"Unavailable",
        r.billingOut?"Sign in on the API platform.":apiScope))], "No balances reported."),
    section("Reset cards", items, "This source does not report card inventory."));
}

// Keep the account visible while paging through wide tables. Only show the
// controls when the viewport or the translated column labels require them.
function updateScroll() {
  const box = $("table-scroll");
  if (!box) return;
  const end = box.scrollWidth - box.clientWidth;
  box.classList.toggle("scrolled",box.scrollLeft>1);
  $("scroll-controls").hidden = end <= 1;
  $("scroll-left").disabled = box.scrollLeft <= 1;
  $("scroll-right").disabled = box.scrollLeft >= end - 1;
}
const tableSize = new ResizeObserver(()=>{
  const grid=$("readings"), lane=grid?.querySelector(".pace-band");
  if (lane) {
    const bounds=grid.getBoundingClientRect(), rect=lane.getBoundingClientRect();
    grid.style.setProperty("--past-width",Math.max(0,rect.left-bounds.left)+"px");
    grid.style.setProperty("--later-width",Math.max(0,bounds.right-rect.right)+"px");
  }
  updateScroll();
});

function table(caption, columns, rows, cells) {
  const box = div("panel table");
  box.tabIndex = 0;
  box.id = "table-scroll";
  box.setAttribute("role","region");
  box.setAttribute("aria-label",caption);
  const body = el("tbody", "", rows.map(row => el("tr", "", cells(row).map((value, i) => {
    const cell = el(i ? "td" : "th", "", value);
    cell.dataset.column = columns[i][0];
    if (i === 0) cell.scope = "row";
    return cell;
  }))));
  const originals = Array.from(body.rows);
  const records = new Map(originals.map((tr,i) => [tr, rows[i]]));
  const headers = columns.map(([key,title]) => {
    const icon = span("", "sort-icon");
    icon.setAttribute("aria-hidden","true");
    const button = el("button","sort",key==="pace" ? span([span("Pace · ","pace-title"),"Now → reset"]) : title,icon);
    button.type = "button";
    button.id = "sort-" + key;
    button.setAttribute("aria-description","Sortable");
    button.setAttribute("commandfor","readings");
    button.setAttribute("command","--sort");
    const header = el("th","",button);
    header.dataset.column = key;
    header.scope = "col";
    return header;
  });
  const grid = el("table", "", el("caption","sr-only",caption), el("thead","",el("tr","",headers)),body);
  grid.id = "readings";
  box.append(grid);
  function scrollButton(step) {
    const button = el("button","",step < 0 ? "←" : "→");
    button.type = "button";
    button.id = step < 0 ? "scroll-left" : "scroll-right";
    button.title = step < 0 ? "Previous columns" : "Next columns";
    button.setAttribute("aria-label",button.title);
    button.setAttribute("aria-controls",box.id);
    button.onclick = () => {
      const [pinned,...widths]=headers.map(th=>th.getBoundingClientRect().width);
      box.scrollTo({
        left:columnPage(widths,box.clientWidth-pinned,box.scrollLeft,step),
        behavior:matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth"
      });
    };
    return button;
  }
  const arrows = div("scroll-controls",scrollButton(-1),scrollButton(1));
  arrows.id = "scroll-controls";
  arrows.hidden = true;
  box.addEventListener("scroll",updateScroll);
  const reset = el("button","clear-sort","Clear sort");
  reset.title = view === "budgets" ? "Restore priority order" : "Restore original order";
  reset.type = "button";
  const hint = span("","sort-hint");
  function apply(index, descending, push) {
    const column = columns[index];
    for (const h of headers) h.removeAttribute("aria-sort");
    let ordered = originals;
    if (column) {
      headers[index].setAttribute("aria-sort",descending ? "descending" : "ascending");
      const value = column[2];
      ordered = Array.from(body.rows).sort((a,b) => compareValues(value(records.get(a)), value(records.get(b)),descending));
    }
    for (const tr of ordered) {
      if (body.moveBefore && body.isConnected) body.moveBefore(tr,null);
      else body.append(tr);
    }
    reset.hidden = !column;
    hint.textContent = column ? (column[0]==="pace"?"Pace":column[1]) + (descending ? " · descending" : " · ascending") : "Click a column to sort.";
    if (push) {
      history.pushState(null,"",route({sort:column?.[0],descending}));
      $("sort-status").textContent = column ? "Sorted by " + hint.textContent : "Original order restored";
      if (!column) headers[0].firstChild.focus();
    }
  }
  function sort(button) {
    const th = button.closest("th");
    apply(th.cellIndex,th.getAttribute("aria-sort") === "ascending",true);
  }
  grid.addEventListener("command",event => { if (event.command === "--sort") sort(event.source); });
  if (!("commandForElement" in HTMLButtonElement.prototype)) {
    for (const h of headers) h.firstChild.onclick = () => sort(h.firstChild);
  }
  reset.onclick = () => apply(-1,false,true);
  const params = new URLSearchParams(location.search);
  apply(columns.findIndex(c => c[0] === params.get("sort")),params.get("order") === "desc",false);
  const key=grid.querySelector(".pace-band") && div("band-key",
    span("Forecast","forecast-key"),span("Even","even-key"),
    grid.querySelector(".expected-guide") && span("Earlier reset","expected-key"),
    grid.querySelector(".short-point") && span("5h","short-key"));
  return div("table-group", div("sort-info",span(count(rows.length,"row"),"row-count"),hint,reset,key,arrows), box);
}

function historyPage(finished) {
  heading("Past resets", "The last observed balance is an estimate of what expired. Usage after the last reading may reduce it.");
  if (!finished.length) return empty(snapshot.standalone ? "History is unavailable with the standalone reader."
    : snapshot.missingStatus ? "Could not read reset history." : "No completed budgets have been reported yet.");
  return table("Completed budgets", [["account","Account",accountName],["reset","Reset",r=>r.reset],
    ["read","Last read",r=>r.read],["gap","Gap to reset",r=>r.reset-r.read],["left","Unused at last read",r=>r.left]],
    finished, r => [identity(r,r.label),stamp(r.reset),stamp(r.read),duration(r.reset-r.read),el("strong","",pct(r.left))]);
}

function sourcesPage(rows, sources) {
  const silent = rows.filter(r => r.kind === "none" && !antSignedOut(r));
  heading("Reading status", snapshot.standalone ? "These readings come from the local command line tool."
    : "Refresh checks the local feed. The reader schedules provider checks independently.");
  const status = sources.map(s => {
    const old = !s.read || now - s.read > MAX_AGE;
    const trouble = s.error || (old && !s.passive) || snapshot.missingStatus || snapshot.offline || failure;
    const state = s.error || (trouble ? (!s.read ? "Not read" : "Old reading") : s.active ? "Reading" :
      s.passive && (old || !s.quota?.length) ? "Waiting for activity" : s.fallback ? "Current · Fallback" : "Current");
    return { ...s, state, trouble, next: snapshot.offline || snapshot.missingStatus ? null : s.next };
  });
  return div("stack", status.length ? table("Reader status", [["source","Source",accountName],
    ["status","Status",s=>s.state],["read","Last success",s=>s.read],["tried","Last attempt",s=>s.tried],
    ["next","Next check",s=>s.next]],status,s=>[identity(s, antSignedOut(s) ? "DeepSeek credits" : s.every ?
      (s.passive ? "Status line · " : s.product==="Claude Code" ? "cswap · " : s.product==="Antigravity CLI" ? "agy · " : "")+
      (s.remote ? "Remote · " : s.passive || s.product==="Codex CLI" ? "Local · " : "")+"Every " + s.every + " min" : ""),
      div("",span(s.state, s.trouble ? "warning" : "ok"),
        !!s.quota?.length && div("sub muted",s.quota.map(w=>(w.hours===5?"5h":"Weekly")+" "+pct(w.used)).join(" · ")),
        s.fallbackError && div("sub muted","Fallback · ",s.fallbackError)), stamp(s.read), stamp(s.tried),
      antSignedOut(s) ? antLogin() : !s.next ? "—" : s.next <= now ? "Queued" : stamp(s.next)])
    : !silent.length && empty("Reader status unavailable."),
    silent.length > 0 && section("No usage number", silent.map(r => entry(r, r.untracked || (r.error ? "Reading unavailable" : r.label),
      r.billingOut ? "API signed out" : "Unknown", r.messages ? "Messages · "+r.messages.hour+" last hour · "+r.messages.day+" last day" : "Excluded from pace"))));
}

function heading(title, text) {
  $("headline").textContent = title;
  $("summary").replaceChildren(...[text].flat());
}

function resetClocks(rows, finished, plan) {
  const panel = $("clocks");
  panel.hidden = view !== "budgets" || (rows.some(antSignedOut) && !rows.some(r=>r.kind==="budget"));
  panel.replaceChildren();
  if (panel.hidden) return;
  const {budget, short, last} = resetTimes(rows, finished, now);
  function tile(title, row, past = false) {
    const at = past ? row?.reset : row?.due;
    const value = at ? stamp(at, countdown(Math.abs(at - now))) : span("—");
    if (at) {
      value.dataset.tick = past ? "since" : "until";
      value.setAttribute("role", "timer");
      value.translate = false;
    }
    const who = row?.planned ? row.product+(row.manual?" · Estimate":" · Tibo plan") : row && inlineAccount(row);
    return div("clock" + (row?.planned ? " planned" : ""),
      div("clock-title",title), div("digits",value, past && at && span(" ago")),
      div("clock-detail", at ? [who, " · ", stamp(at)] : past ? "No reset history" : "No current time reported"));
  }
  panel.append(div("clock-grid panel", tile(budget?.planned ? (budget.manual?"Expected budget reset":"Planned budget reset by") : grant(budget)?"Next gift expiry":"Next budget reset",budget),
    tile("Next short window",short), tile("Last recorded reset",last,true)));
  if (!rows.some(chatBudget)) return;
  if (plan) {
    const source = el("a", "", "Tibo’s announcement ↗");
    source.href = plan.link;
    source.target = "_blank";
    source.rel = "noreferrer noopener";
    const info = plan.by ? ["ChatGPT reset planned by ",stamp(plan.by),". The earliest deadline sets pace."]
      : ["ChatGPT reset announced without a confirmed time."];
    panel.append(div("plan-note",span(info),source));
  } else if (snapshot.announcement?.unknown || now - snapshot.announcement?.checked > 600000) {
    panel.append(div("plan-note","Tibo’s feed is unavailable."));
  }
}

function updateTitle(t) {
  const title = resetTitle(clockRows,t);
  if (document.title !== title) document.title = title;
}

function tick() {
  if (!snapshot) return;
  const t = Date.now();
  if ((expected>now && expected<=t) || activePlan(snapshot.announcement,now) !== activePlan(snapshot.announcement,t)) return draw();
  updateTitle(t);
  if (document.hidden || !["budgets","limits"].includes(view)) return;
  for (const timer of document.querySelectorAll("[data-tick]")) {
    const delta = Date.parse(timer.dateTime) - t;
    if (timer.dataset.tick === "empty" && delta <= 0) {
      timer.textContent = "May be empty";
      timer.translate = true;
      continue;
    }
    if (timer.dataset.tick !== "since" && delta <= 0) return draw();
    timer.textContent = countdown(Math.abs(delta));
  }
}

function warnings(rows, sources) {
  const alerts = [];
  if (location.protocol === "https:" && [...rows, ...sources].some(r => r.slot != null && !addresses[r.slot]))
    alerts.push("Some email labels are unavailable. Those accounts show their numbers.");
  if (snapshot.mode==="--preview") alerts.push("Imported snapshot · Sampling is paused for handover.");
  if (snapshot.mode==="--collect" && !snapshot.polling) alerts.push("Local sampling stopped. Check storage and restart the reader.");
  if (failure || snapshot.offline) alerts.push("Refresh failed. Showing the last snapshot from " + date(snapshot.checked) + ".");
  else if (snapshot.partial || snapshot.missingStatus) alerts.push("Some usage or history data could not be read.");
  const old = rows.filter(r => r.kind !== "none" && (unreliable(r) || (r.used == null && r.kind !== "balance")));
  const issues = sources.filter(s => !antSignedOut(s) && (s.error || (!s.passive && (!s.read || now - s.read > MAX_AGE))));
  if (view==="budgets" && !product && rows.some(antSignedOut)) {
    const info = link("Ant MaaS · DeepSeek credits · Signed out →","credits");
    info.href = route({view:"credits",provider:"Ant MaaS"});
    alerts.push(info);
  }
  const affected = new Set([...old,...issues].map(r => r.account));
  if (!failure && !snapshot.offline && affected.size && view !== "sources") {
    alerts.push(link("Old or missing readings on " + count(affected.size, "account") + ". Check sources →","sources"));
  }
  const near = inventory(rows.map(r => cardReading(r, now)))
    .filter(c => c.expires && c.expires - now < DAY && !unreliable(c.row));
  if (near.length && view !== "credits") {
    alerts.push(link(count(near.reduce((sum,c) => sum + c.count, 0),"reset card") + " expiring within 24 hours →","credits"));
  }
  $("alerts").replaceChildren(...alerts.map(text => div("alert",text)));
}

function draw() {
  if (!snapshot) return;
  const focused = document.activeElement?.id;
  const previous = $("table-scroll");
  const position = previous && { x: previous.scrollLeft, y: previous.scrollTop };
  now = Date.now();
  controls();
  const filter = providerFilter(snapshot.rows, product);
  const offline = Boolean(failure || snapshot.offline);
  expected=override==null ? snapshot.expectedReset : Number(override);
  if (!Number.isFinite(expected) || expected>253402214399999) expected=null;
  const announced=activePlan(snapshot.announcement,now);
  const plan=earliestPlan(announced,expected,now);
  const rows = snapshot.rows.filter(filter).map(r => evaluate(offline ? { ...r, stale: true } : r, now, plan));
  clockRows = rows;
  updateTitle(now);
  const sources = snapshot.sources.filter(filter);
  warnings(rows, sources);
  resetClocks(rows,snapshot.finished.filter(filter),announced);
  estimateControls(rows);
  const content = { budgets: overview, limits, credits, history: () => historyPage(snapshot.finished.filter(filter)),
    sources: () => sourcesPage(rows,sources) }[view](rows);
  tableSize.disconnect();
  $("content").replaceChildren(content);
  if (document.querySelector(".mail sup"))
    $("content").append(note("* Chrome profile email. The service login may differ."));
  if (previous && $("table-scroll")?.getAttribute("aria-label") === previous.getAttribute("aria-label")) {
    $("table-scroll").scrollTo(position.x,position.y);
  }
  if ($("table-scroll")) {
    tableSize.observe($("table-scroll"));
    tableSize.observe($("readings"));
    updateScroll();
  }
  $("checked").replaceChildren(span("",offline ? "dot offline" : "dot"),
    stamp(snapshot.checked, (offline ? "Last check " : "Checked ") + date(snapshot.checked, "clock")));
  $("mode").textContent = "Read only · " + (snapshot.standalone ? "Standalone" : snapshot.polling ? "Local reader" : "Local feed") + " · " +
    (zone === "local" ? Intl.DateTimeFormat().resolvedOptions().timeZone : zone);
  if (/^(budget-|sort-|table-scroll|scroll-)/.test(focused)) $(focused)?.focus({ preventScroll: true });
}

async function refresh() {
  if ($("refresh").disabled) return;
  $("refresh").disabled = true;
  try {
    const lookup = location.protocol === "https:" && (!document.hidden || !snapshot) ? fetch(new URL("labels.json", import.meta.url), {
      cache: "no-store", headers: { "X-Usage": "local" }, signal: AbortSignal.timeout(5000)
    }).then(r => r.ok ? r.json() : {}).catch(() => ({})) : addresses;
    const response = await fetch(new URL("usage.json", import.meta.url), {
      cache: "no-store", headers: { "X-Usage": "local" }, signal: AbortSignal.timeout(50000)
    });
    if (!response.ok) {
      if (response.status === 403) {
        snapshot = null;
        addresses = {};
        clockRows = [];
        updateTitle(Date.now());
        $("clocks").replaceChildren();
        $("estimate").hidden=true;
        tableSize.disconnect();
        $("content").replaceChildren();
        $("alerts").replaceChildren();
        $("product").hidden = true;
        $("product").replaceChildren();
        delete $("product").dataset.items;
        $("layout").hidden = true;
        document.body.classList.remove("tabular");
        heading("Owner access required", "Connect with the owner’s Tailscale login.");
        $("checked").textContent = "Access denied";
        return;
      }
      throw Error();
    }
    const data = await response.json();
    if (!Array.isArray(data.rows)) throw Error();
    addresses = await lookup;
    snapshot = data;
    failure = false;
  } catch {
    failure = true;
    if (!snapshot) {
      heading("Usage unavailable", "The local reader did not respond. Try Refresh when the reader is running.");
      $("checked").textContent = "Offline";
    }
  } finally {
    $("refresh").disabled = false;
  }
  draw();
}

document.addEventListener("click", event => {
  const item = event.target.closest("a[data-view]");
  if (!item || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  navigate(new URL(item.href));
  views.find(a => a.dataset.view === view)?.focus({ preventScroll: true });
  window.scrollTo(0, 0);
});
$("zone").onchange = () => navigate(route({ tz: $("zone").value }), true);
$("product").onchange = () => navigate(route({ provider: $("product").value }));
for (const button of layouts) button.onclick = () => navigate(route({compare:button.dataset.layout === "table"}));
$("refresh").onclick = refresh;
window.addEventListener("popstate", () => { selected = null; draw(); });
compact.addEventListener("change", draw);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    draw();
    refresh();
  }
});
// The integrated collector serves a snapshot. Reading it in the background
// keeps reset times current and never starts an extra provider check.
setInterval(() => { if (!document.hidden || snapshot?.mode === "--collect") refresh(); }, 30_000);
setInterval(tick, 1000);
refresh();
