// The feed is a read-only view of an existing collector. It owns sampling,
// per-window history, short-window ceilings and matching tools to web accounts.
// Project onto a small schema here. Never relay identifiers, plans, arbitrary
// notes or provider errors to the browser.
const products = new Set(["Claude", "Claude API", "Claude Code", "Antigravity CLI", "ChatGPT", "Codex CLI", "Codex", "Google One",
  "Gemini", "Grok", "DeepSeek", "Doubao", "Kimi", "Qwen", "Mistral", "Copilot",
  "Perplexity", "GLM", "MiniMax", "Manus", "z.ai", "Ant MaaS"]);
const kinds = new Set(["budget", "window", "part", "balance", "none"]);
const numeric = n => Number.isFinite(n) && n >= 0 ? n : null;
const percent = n => n <= 100 ? numeric(n) : null;
const stamp = value => typeof value === "string" ? numeric(Date.parse(value)) : null;
const chartSamples = items => list(items).slice(-96).filter(p => Array.isArray(p) && Number.isFinite(p[0]) && percent(p[1]) != null)
  .map(([at,used]) => [at,used]);
const list = items => Array.isArray(items) ? items : [];
const issue = error => !error ? "" : ["Profile unavailable","Account mismatch","Keychain unavailable","No fresh quota"].includes(error) ? error
  : /401|signed out|expired session|session expired|沒有登入|登入過期/i.test(error)
  ? "Signed out" : "Read failed";

function title(r, hours) {
  if (r.product==="Google One") return "AI credits";
  if (r.product === "Ant MaaS") return "DeepSeek credits";
  if (r.product === "Claude API" && r.limit === "API gift credit") return "API gift credit";
  if (r.product === "Claude API" && r.kind === "balance") return "Prepaid API credits";
  if (r.product === "Claude API" && r.kind === "none") return r.limit === "No active gift" ? "No active gift" : "Billing";
  if (r.product === "Kimi" && r.kind === "budget") return "Monthly budget";
  if (r.product === "DeepSeek" && r.kind === "balance") return "API balance";
  const period = hours === 168 ? "Weekly" : hours >= 48 && hours % 24 === 0
    ? hours / 24 + "-day" : hours ? hours + "-hour" : "";
  const model = ["Fable", "Opus", "Sonnet", "Haiku", "Code review", "Codex Spark"]
    .find(name => r.limit?.startsWith?.(name));
  if (r.kind === "part") return (model || "Model") + " cap";
  if (r.kind === "balance") return "Credit balance";
  if (r.kind === "none") return "No published limit";
  if (r.limit?.startsWith?.("Duet")) return r.kind === "budget" ? "Duet credits" : "Duet daily cap";
  if (r.kind === "window") return (period || "Short") + " window";
  if (r.amount) return "Credit allowance";
  return (period || "Usage") + " budget";
}

function balance(left) {
  if (left === "無限" || left === "Unlimited") return "Unlimited";
  if (left === "None") return "None";
  if (typeof left !== "string") return null;
  const m = /^([$¥]?)([\d,]{1,14}(?:\.\d{1,4})?)( 點| credits?|（網站沒有寫單位）)?$/.exec(left);
  if (!m) return null;
  return m[1] + m[2] + (m[1] ? "" : m[3]?.startsWith("（") ? " (unit unknown)" : " credits");
}

function resetCards(r) {
  const cards = [];
  let unread = !Array.isArray(r.cards) || /沒讀到有沒有重置卡|cards? (?:not read|unavailable)/i.test(r.note);
  for (const c of list(r.cards)) {
    const expires = stamp(c?.expires_at);
    if (!Number.isSafeInteger(c?.count) || c.count < 0 || (c.expires_at && !expires)) {
      unread = true;
      continue;
    }
    const name = /full reset|完整/i.test(c.name) ? "Full reset" : /Fable/i.test(c.name) ? "Fable reset"
      : /每週|weekly/i.test(c.name) ? "Weekly reset" : "Reset card";
    if (c.count) cards.push({ name, count: c.count, expires });
  }
  // The feed supplies [] even for limits without a card endpoint.
  const supported = r.kind === "budget" && !r.amount && ["Claude","ChatGPT","Grok"].includes(r.product);
  return { cards, cardStatus: cards.length || supported ? (unread ? "unread" : "read") : null };
}

function allowance(amount, product) {
  const limit = numeric(amount?.limit), used = numeric(amount?.used);
  const unit = product === "Ant MaaS" ? "Credits" : "$";
  if (amount?.unit !== unit || !limit || used == null || used > limit) return null;
  return { unit, limit, used, usable: Math.min(limit - used, numeric(amount.usable) ?? limit - used) };
}

// Slot numbers supplied by the reader are already anonymous. Give other
// identifiers opaque session-local slots instead of displaying or hashing them.
function slots() {
  const aliases = new Map();
  return (product, id) => {
    if (!products.has(product)) product = "Other";
    const agy=product==="Antigravity CLI" && /^(?:(\d{1,2})-)?(gemini|3p)$/.exec(id);
    if (agy) {
      const model=agy[2]==="gemini"?"Gemini":"Claude + GPT";
      return {product,model,...(agy[1] && {slot:agy[1]}),
        account:[product,agy[1],model].filter(Boolean).join(" · ")};
    }
    if (id == null || id === "" || id === "?") return { product, account: product };
    if (/^\d{1,2}$/.test(String(id))) {
      return { product, slot: String(id), account: product + (String(id) === "0" ? " · Default" : " · " + id) };
    }
    if (!aliases.has(id)) aliases.set(id, aliases.size + 1);
    return { product, account: product + " · Account " + aliases.get(id) };
  };
}

function normalize(r, slot) {
  const identity = slot(r.product, r.account);
  const hours = numeric(r.window_hours) || null;
  const amount = allowance(r.amount, r.product);
  const tools = [];
  if (list(r.used_by).some(x => /^Codex CLI/.test(x))) tools.push("Codex CLI");
  if (list(r.used_by).some(x => /^Claude Code/.test(x))) tools.push("Claude Code");
  const reset = stamp(r.resets_at);
  const sent = /最近 1 小時送了 (\d+) 則給它，最近 24 小時 (\d+) 則/.exec(r.note);
  const invalid = (r.used_pct != null && percent(r.used_pct) == null)
    || (r.resets_at != null && !reset) || (r.usable_pct != null && percent(r.usable_pct) == null);
  return {
    ...identity, kind: r.kind, label: title(r, hours), hours, reset,
    ...(r.product==="Antigravity CLI" && r.five_hour_disabled===true && {fiveHourDisabled:true}),
    ...(["cswap","Claude Code","Codex CLI"].includes(r.via) && {via:r.via}),
    messages: sent ? { hour:Number(sent[1]), day:Number(sent[2]) } : null,
    billingOut: r.product === "DeepSeek" && r.kind === "none" && /沒有登入/.test(r.note),
    read: stamp(r.read_at), stale: Boolean(r.stale), tools, amount,
    error: invalid ? "Invalid reading" : issue(r.error),
    untracked: ["Session expired at last check", "No reader connected"].includes(r.untracked) ? r.untracked : null,
    ended: Boolean(r.ended || /這一期已經重置/.test(r.note)),
    used: ["none","balance"].includes(r.kind) || invalid ? null : percent(r.used_pct),
    capacity: amount ? 100 * amount.usable / amount.limit : percent(r.usable_pct),
    samples: chartSamples(r.usage_samples),
    previous: chartSamples(r.previous_samples),
    recent: numeric(r.recent_pct_per_hour),
    balance: r.kind === "balance" ? balance(r.left) : null,
    ...resetCards(r)
  };
}

export function projector() {
  const slot = slots();
  const keys = new Map();
  return (data, status, checked) => {
    if (!Array.isArray(data) || !data.length) throw Error("Missing readings");
    const rows = new Map();
    let partial = false;
    for (const r of data) {
      if (!kinds.has(r?.kind) || typeof r.product !== "string" || !r.id) {
        partial = true;
        continue;
      }
      // A shared limit is already a single row with multiple consumers.
      // Only coalesce duplicate records with the very same source key.
      const key = JSON.stringify([r.product, r.account, r.kind, r.id]);
      if (!keys.has(key)) keys.set(key, keys.size + 1);
      const id = keys.get(key);
      const row = { id, ...normalize(r, slot) };
      if (!rows.has(id) || rows.get(id).read < row.read) rows.set(id, row);
    }
    if (!rows.size) throw Error("No valid readings");
    const sources = list(status?.sources).filter(s => s?.label).map(s => ({
      ...slot(s.label, s.account), read: stamp(s.read_at), tried: stamp(s.tried_at),
      next: stamp(s.next_at), every: numeric(s.every_minutes), error: issue(s.error),
      active: [status.reading,status.reading_cli].some(name=>name && (name===s.name ||
        (name==="cswap-cli" && /^cswap-\d+$/.test(s.name)))),
      ...(["claude-cli","claude-ssh"].includes(s.name) && {passive:true}),
      ...(["codex-ssh","claude-ssh"].includes(s.name) && {remote:true}),
      ...(["Claude Code","Codex CLI"].includes(s.label) && {quota:list(s.quota).filter(w=>[5,168].includes(w?.hours) && percent(w.used)!=null)
        .slice(0,2).map(w=>({hours:w.hours,used:w.used}))}),
      ...(s.fallback === true && { fallback: true }),
      ...(s.fallbackError && { fallbackError: issue(s.fallbackError) })
    }));
    for (const row of rows.values()) {
      if (row.billingOut) {
        const source = sources.find(s => s.account === row.account);
        if (source) source.error = "Signed out";
      }
    }
    // A command line reading can refresh the shared percentage without
    // checking the website's cards. Keep the web observation time separate.
    for (const row of rows.values()) {
      if (!row.cardStatus || !row.tools.length) continue;
      const web = sources.find(s => s.account === row.account);
      if (web) row.cardSource = { read: web.read, error: web.error };
    }
    const finished = list(status?.finished).filter(s => s?.product && stamp(s.resets_at)
      && stamp(s.resets_at) <= checked && stamp(s.read_at) && stamp(s.read_at) <= stamp(s.resets_at)
      && percent(s.left_pct) != null).map(s => ({
        ...slot(s.product, s.account), label: title({ ...s, kind: "budget" }, /每週|week/i.test(s.limit) ? 168 : null),
        read: stamp(s.read_at), reset: stamp(s.resets_at), left: s.left_pct
      })).sort((a,b) => b.reset - a.reset);
    return { rows: [...rows.values()], sources, finished, checked, partial,
      missingStatus: !Array.isArray(status?.sources) || !Array.isArray(status?.finished) };
  };
}

// Coverage annotations belong to the UI, never to history or the raw feed.
export function addCoverage(data, untracked = "") {
  if (!Array.isArray(data) || !data.some(r => r?.id && kinds.has(r.kind))) return;
  for (const name of untracked.split(",")) {
    const [product, reason] = name.trim().split(":");
    if (!products.has(product) || data.some(r => r?.product === product)) continue;
    data.push({ product, kind:"none", id:"untracked", account:"0",
      untracked:reason === "expired" ? "Session expired at last check" : "No reader connected" });
  }
}

export function localFeed(origin, request = fetch, untracked = "") {
  const url = new URL(origin);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw Error("The private feed requires an HTTP origin on 127.0.0.1 with a port");
  }
  async function read(path) {
    const response = await request(new URL(path, url), { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw Error("Local feed unavailable");
    return response.json();
  }
  return async () => {
    const data = await read("data.json");
    const status = await read("status.json").catch(() => null);
    // Optional coverage hints are labels only. They disappear once the
    // reader supplies the provider. Never synthesize a timestamp or usage.
    addCoverage(data,untracked);
    return { data, status };
  };
}

// Coalesce overlapping tabs, never start a second collector. Keep the last
// good snapshot in process memory only, with its original times on failure.
export function reader(source, { standalone = false, clock = Date.now } = {}) {
  const project = projector();
  let saved, pending;
  async function update() {
    try {
      const { data, status } = await source();
      const snapshot = project(data, status, clock());
      if (snapshot.missingStatus && saved) {
        snapshot.finished = saved.finished;
        snapshot.sources = saved.sources;
      }
      if (saved) {
        snapshot.rows = snapshot.rows.map(row => {
          if (!row.error || row.used != null || row.balance != null || row.ended) return row;
          const old = saved.rows.find(prev => prev.id === row.id);
          return old ? { ...old, error: row.error, stale: true } : row;
        });
      }
      return saved = { ...snapshot, standalone };
    } catch {
      if (!saved) throw Error("No snapshot available");
      return { ...saved, offline: true };
    }
  }
  return () => {
    if (standalone && saved && clock() - saved.checked < 60_000) return saved;
    return pending ??= update().finally(() => { pending = undefined; });
  };
}
