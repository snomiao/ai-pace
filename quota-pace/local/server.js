// Read-only HTTP, loopback only. The optional Tailscale Serve path is owner-only.
import { join } from "node:path";
import { addCoverage, localFeed, reader } from "./reader.js";
import { privateOrigin, tailnetOwner } from "../private.js";
import { extraGemini, identitySettings, labels } from "./supplement.js";
import { planReader } from "./plans.js";
import { paceReport } from "./report.js";
import { Collector } from "./collector/engine.ts";
import { peerSnapshot } from "./collector/ssh.ts";
const address = "127.0.0.1";
const port = 56045;
const mount = "/ai-pace/usage/";
const root = import.meta.dir;
const headers = {
  "Cache-Control": "private, no-store",
  "Content-Security-Policy": "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  "Cross-Origin-Resource-Policy": "same-origin", "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "X-Robots-Tag": "noindex",
};
const files = new Map([["/","index.html"],["/usage.js","usage.js"],["/pace.js","pace.js"],["/usage.css","usage.css"]]);
function windowData(m) {
  return { used: m.used_pct, hours: m.window_hours, reset: m.reset_at };
}

export function clean(report) {
  const accounts = [];
  for (const pool of report.pools) {
    for (const [i,m] of pool.meters.entries()) {
      const provider = {codex:"Codex",claude:"Claude",gemini:"Gemini",claude_api:"Claude API"}[pool.pool] || "Provider";
      const meta = m.metadata || {};
      const credits = meta.credits;
      const entry = {
        provider, label:pool.count > 1 ? "Account " + (i+1) : "Local account",
        measured: m.fetched_at, stale:m.freshness?.state !== "fresh" || meta.usage_status === "unavailable",
        windows: meta.window_reset_elapsed ? [] : [windowData(m)],
        credits: credits?.unlimited === true ? "Unlimited" :
          Number.isFinite(credits?.balance) ? credits.balance :
          credits?.has_credits === false ? "None" : null,
      };
      if (meta.other_window) entry.windows.push(windowData(meta.other_window));
      accounts.push(entry);
    }
  }
  return { accounts, errors: report.errors.length, updated: report.evaluated_at };
}
export function fromSummary(report) {
  const { accounts, errors } = clean(report);
  const sources = [], data = [];
  for (const [i, entry] of accounts.entries()) {
    const base = { product: entry.provider, account: entry.label === "Local account" ? "0" : entry.label.slice(8),
      read_at: entry.measured, stale: entry.stale };
    sources.push({ ...base, label: entry.provider });
    for (const w of entry.windows) {
      data.push({ ...base, id: i + "-" + w.hours, kind: w.hours <= 24 ? "window" : "budget",
        used_pct: w.used, window_hours: w.hours, resets_at: w.reset });
    }
    if (!entry.windows.length) data.push({ ...base, id: i + "-expired", kind: "budget", ended: true });
    if (entry.credits != null || entry.provider === "Codex") {
      data.push({ ...base, id: i + "-credits", kind: "balance", left: entry.credits?.toString() });
    }
  }
  if (errors) sources.push({ label: "Other", error: true });
  return { data, status: { sources, finished: [] } };
}

async function collect(config = join(root,"accounts.toml")) {
  const child = Bun.spawn([join(root,"../target/release/quota-pace"),"summary","--json","--config",config],
    {stdout:"pipe",stderr:"ignore",timeout:45000});
  const report = await new Response(child.stdout).json();
  if (await child.exited !== 0) throw Error("Summary unavailable");
  return fromSummary(report);
}

export function chooseReader(origin, args, untracked, merge) {
  if (origin && !args.length) {
    const source = localFeed(origin, fetch, untracked);
    return reader(async () => {
      const result = await source();
      merge?.(result.data, result.status);
      return result;
    });
  }
  if (!origin && args[0] === "--standalone" && args.length <= 2) {
    return reader(() => collect(args[1]), { standalone: true });
  }
  throw Error("Choose one source: set QUOTA_PACE_FEED_ORIGIN or pass --standalone [config]");
}
// A handover can leave some sources on their original signed-in machine.
// Read its existing observations only. Never merge overlapping queues.
export function combineSnapshots(local, peer, clock = Date.now) {
  let cached, until = 0, pending;
  return async () => {
    if (!cached || clock() >= until) {
      pending ??= peer().then(result => {
        if (!Array.isArray(result?.data) || !Array.isArray(result.status?.sources) ||
            !Array.isArray(result.status?.finished) || !result.status.polling || result.status.combined)
          throw Error("Unavailable reader");
        cached = result;
        until = clock()+15000;
      }).finally(()=>{pending=undefined;});
      await pending;
    }
    const {data,status} = local();
    const keys = new Set(status.sources.map(s=>s.name));
    if (cached.status.sources.some(s=>!s.name || keys.has(s.name))) throw Error("Overlapping sources");
    return {data:[...cached.data,...data],status:{...status,combined:true,
      reading:status.reading || cached.status.reading,
      sources:[...cached.status.sources,...status.sources],
      finished:[...cached.status.finished,...status.finished]
        .sort((a,b)=>b.resets_at.localeCompare(a.resets_at)).slice(0,12)}};
  };
}

export function handler(owner = null, readUsage, accountLabels = {}, snapshot, feedOnly = false) {
  return async req => {
    const url = new URL(req.url);
    const allowed = privateOrigin(req, port, owner);
    if (!allowed || req.method !== "GET") return new Response(null,{status:403,headers});
    if (feedOnly && !["/data.json","/status.json"].includes(url.pathname))
      return new Response(null,{status:404,headers});
    if (url.pathname === mount.slice(0,-1)) {
      return new Response(null,{status:308,headers:{...headers,Location:mount}});
    }
    const path = url.pathname.startsWith(mount) ? "/" + url.pathname.slice(mount.length) : url.pathname;
    const origin = req.headers.get("Origin");
    const site = req.headers.get("Sec-Fetch-Site");
    // The compatibility feed has no browser login. Never expose raw rows
    // on the proxy, including if a proxy strips the mount prefix.
    if (snapshot && (path === "/data.json" || path === "/status.json")) {
      if (url.pathname !== path || allowed !== "http://127.0.0.1:" + port ||
          (origin && origin !== allowed) || (site && site !== "same-origin") ||
          ["Forwarded","X-Forwarded-For","X-Forwarded-Host","X-Forwarded-Proto","Tailscale-User-Login"]
            .some(name => req.headers.has(name))) return new Response(null,{status:403,headers});
      try {
        const raw = await snapshot();
        return Response.json(path === "/data.json" ? raw.data : raw.status,{headers});
      } catch {return new Response(null,{status:503,headers});}
    }
    // Direct links may arrive from another origin. Only the empty shell
    // can load that way. The data request must originate on this page.
    if (path === "/usage.json" || path === "/labels.json" || path === "/pace.json") {
      if ((origin && origin !== allowed)
        || (site && site !== "same-origin") || req.headers.get("X-Usage") !== "local") {
        return new Response(null,{status:403,headers});
      }
      if (path === "/labels.json") {
        if (!owner || allowed !== "https://" + owner.host || site !== "same-origin")
          return new Response(null,{status:403,headers});
        return Response.json(accountLabels,{headers});
      }
      if (path === "/pace.json" && (url.pathname !== path || allowed !== "http://127.0.0.1:" + port ||
          ["Forwarded","X-Forwarded-Host","X-Forwarded-Proto"].some(name => req.headers.has(name))))
        return new Response(null,{status:403,headers});
      try {
        const usage = await readUsage();
        return Response.json(path === "/pace.json" ? paceReport(usage) : usage,{headers});
      }
      catch { return new Response(null,{status:503,headers}); }
    }
    const asset = files.get(path);
    if (!asset) return new Response(null,{status:404,headers});
    return new Response(Bun.file(join(root,asset)),{headers});
  };
}

if (import.meta.main) {
  const owner = process.env.QUOTA_PACE_TAILSCALE === "1" ? tailnetOwner() : null;
  const origin = process.env.QUOTA_PACE_FEED_ORIGIN;
  const args = process.argv.slice(2);
  const mode = args.length === 1 && ["--preview","--collect"].includes(args[0]) ? args[0] : null;
  if (mode && origin) throw Error("Choose only one reader");
  const peer = process.env.QUOTA_PACE_SNAPSHOT_HOST;
  const feedOnly = process.env.QUOTA_PACE_FEED_ONLY === "1";
  if (feedOnly && (owner || mode !== "--collect" || peer)) throw Error("Feed only requires a local collector");
  if (peer && !mode) throw Error("A snapshot host requires an integrated reader");
  const collector = mode ? new Collector() : null;
  const local = collector ? () => collector.snapshot() : null;
  const snapshot = peer ? combineSnapshots(local,()=>peerSnapshot(peer)) : local;
  if (peer) await snapshot(); // Check for overlapping sources before starting any poll.
  const settings = (origin || mode) && owner ? identitySettings(process.env.QUOTA_PACE_SLOTS) : {};
  const slot = process.env.QUOTA_PACE_GEMINI_SLOT;
  const accounts = labels(settings);
  const merge = slot && accounts[slot]?.profile ? extraGemini(slot,accounts[slot].email) : null;
  const read = snapshot ? reader(async () => {
    const result = await snapshot();
    addCoverage(result.data,process.env.QUOTA_PACE_UNTRACKED);
    return result;
  }) : chooseReader(origin, args, process.env.QUOTA_PACE_UNTRACKED, merge);
  const plans = !feedOnly && (origin || mode) ? planReader() : null;
  plans?.();
  const options = {
    hostname: address, port, idleTimeout: 60, development: false,
    fetch: handler(owner, async () => ({ ...await read(), mode, polling:collector?.active, announcement:plans?.(),
      expectedReset:collector?.config.expectedReset ? Date.parse(collector.config.expectedReset) : null }), accounts, snapshot, feedOnly)
  };
  // Bun --hot preserves globals. Replace handlers without rebinding the port.
  const previous = globalThis.aiPaceUsage;
  const server = previous?.server ?? Bun.serve(options);
  if (previous) {
    server.reload(options);
    previous.collector?.stop();
    if (previous.stop) {
      process.off("SIGTERM", previous.stop);
      process.off("SIGINT", previous.stop);
    }
  }
  globalThis.aiPaceUsage = {server, collector, stop:null};
  // Binding the exclusive loopback port comes first. Preview never starts
  // a poll, even on page refresh or a request to the compatibility feed.
  if (mode === "--collect") {
    const stop = () => { collector.stop(); process.exit(0); };
    globalThis.aiPaceUsage.stop = stop;
    process.on("SIGTERM",stop);
    process.on("SIGINT",stop);
    void collector.start();
  }
}
