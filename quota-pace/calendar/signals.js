// Public feeds only use posts by Tibo. No quota history, credentials or D1.
const source = "https://tibo.watch/feed.xml";
const titles = {
  completed: "Reset reported by Tibo",
  card: "Reset card announced by Tibo",
  planned: "Reset forecast",
  hint: "Reset hint",
};
export async function parseSignals(response) {
  // HTMLRewriter treats link as a void element. Give RSS links a paired tag.
  const xml = (await response.text()).replaceAll("<link>", "<postlink>").replaceAll("</link>", "</postlink>");
  const items = [];
  const parser = new HTMLRewriter().on("item", {
    element() { items.push({ title: "", guid: "", pubdate: "", postlink: "" }); }
  });
  for (const key of ["title", "guid", "pubdate", "postlink"]) {
    parser.on("item " + key, {
      text(chunk) { items.at(-1)[key] += chunk.text; }
    });
  }
  await parser.transform(new Response(xml)).text();
  const seen = new Set();
  const signals = [];
  for (const item of items) {
    const id = /^x:(\d{15,22})$/.exec(item.guid.trim())?.[1];
    const link = "https://x.com/thsottiaux/status/" + id;
    if (!id || item.postlink.trim() !== link || seen.has(id)) continue;
    const title = item.title.trim();
    let category = /^\[(planned|completed|hint|credit)\]/.exec(title)?.[1];
    if (category === "credit") {
      if (!/\b(banked|reset cards?)\b/i.test(title)) continue;
      // A suggestion about a future grant is only a hint.
      category = /\b(perhaps|might|maybe|soon)\b/i.test(title) ? "hint" : "card";
    }
    const time = Date.parse(item.pubdate);
    if (!category || !Number.isFinite(time)) continue;
    seen.add(id);
    signals.push({ category, at_utc: new Date(time).toISOString(), link });
  }
  if (!signals.length) throw Error("Feed unavailable");
  return signals.sort((a,b) => Date.parse(b.at_utc)-Date.parse(a.at_utc));
}

export async function liveSignals(path, http = fetch) {
  const response = await http(source, {
    redirect: "manual", signal: AbortSignal.timeout(8000),
    cf: { cacheEverything: true, cacheTtl: 300 },
  });
  if (!response.ok || Number(response.headers.get("content-length")) > 1_000_000) {
    throw Error("Feed unavailable");
  }
  const rows = await parseSignals(response);
  const headers = { "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" };
  if (path === "/feed.xml") {
    // Only fixed labels, ISO times and allowlisted URLs with numeric IDs reach XML.
    const items = rows.map(row => `<item><title>${titles[row.category]}</title>
<link>${row.link}</link><guid>${row.link}</guid>
<pubDate>${new Date(row.at_utc).toUTCString()}</pubDate></item>`).join("\n");
    return new Response(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Codex reset announcements</title>
<link>https://ai-pace.pages.dev/</link>
<description>Public posts from Tibo via tibo.watch, dated by publication time.</description>
${items}</channel></rss>`, { headers:{...headers, "Content-Type":"application/rss+xml; charset=utf-8"} });
  }
  return Response.json(path === "/signals.json" ? rows : {source, signals:rows}, {headers});
}
