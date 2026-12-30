import { parseSignals } from "../calendar/signals.js";
import { DAY, HOUR } from "./pace.js";

const offsets = { PST:-8, PDT:-7, UTC:0, GMT:0, JST:9 };
const clock = /\b(0?[1-9]|1[0-2])(?::([0-5]\d))?\s*(am|pm)\s*(PST|PDT|UTC|GMT|JST)\b/gi;

// Publication is not the reset. Only use an explicit, dated time from a
// global reset announcement, never a hint, credit, guess or scoped grant.
export function deadline(text, published) {
  // A completed Plus reset followed by a separate, unqualified forecast.
  text = text.replace(/^Plus reset got a bit stuck, but done now\.\s+Tomorrow there is another one\b/i,
    "Tomorrow there is another reset");
  const times = [...text.matchAll(clock)];
  const days = [...text.matchAll(/\b(today|tomorrow)\b/gi)];
  if (times.length !== 1 || days.length !== 1 || !/\breset(?:s|ting)?\b/i.test(text)
    || /\b(?:card|cards|credits?|banked|perhaps|might|maybe|guess|only|plus|pro|team|enterprise|business|free|cancelled|canceled|delayed)\b/i.test(text))
    return null;
  const [,hour,minute,period,zone] = times[0];
  const offset = offsets[zone.toUpperCase()] * HOUR;
  const localDay = Math.floor((published + offset) / DAY);
  const day = localDay + Number(days[0][1].toLowerCase() === "tomorrow");
  const by = day * DAY + ((Number(hour) % 12) + (/pm/i.test(period) ? 12 : 0))*HOUR
    + Number(minute || 0)*60000 - offset;
  return by > published ? by : null;
}

export async function planFromFeed(response, now) {
  const xml = await response.text();
  if (xml.length > 1000000) throw Error("Unexpected feed size");
  const announcements = await parseSignals(new Response(xml));
  const latest = announcements.find(a=>["planned","completed"].includes(a.category)
    && Date.parse(a.at_utc)<=now);
  if (!latest || latest.category!=="planned" || now-Date.parse(latest.at_utc)>2*DAY) return null;
  const items = [];
  const parser = new HTMLRewriter().on("item",{element(){items.push({title:"",guid:"",description:""});}});
  for (const field of ["guid","title","description"]) parser.on("item "+field,{text(t){items.at(-1)[field]+=t.text;}});
  await parser.transform(new Response(xml)).text();
  const item=items.find(r=>r.guid.trim()==="x:"+latest.link.split("/").at(-1));
  if (!item) return null;
  return forecast(item.description.trim() || item.title.trim(),Date.parse(latest.at_utc),latest.link,now);
}

function forecast(text,published,link,now) {
  if (!/\breset(?:s|ting)?\b/i.test(text) || /\b(?:credits?|cards?|banked|already|completed|cancelled|canceled)\b/i.test(text)) return null;
  const by=deadline(text,published);
  if (by && by <= now) return null;
  return {published,by,link};
}

// Use the combined public sources. A valid snapshot with no active plan
// is authoritative, so an older RSS entry cannot revive a completed reset.
export async function planFromSnapshot(response, now) {
  const raw = await response.text();
  if (raw.length > 1000000) throw Error("Unexpected snapshot size");
  const data = JSON.parse(raw);
  const age = now - Date.parse(data.snapshotAt);
  if (data.schemaVersion !== 2 || !(age >= -60000 && age < 600000) || !Array.isArray(data.events))
    throw Error("Unavailable snapshot");
  const events = data.events.filter(e => {
    const id = /^x:(\d{15,22})$/.exec(e.id)?.[1];
    return id && e.originalUrl === "https://x.com/thsottiaux/status/" + id &&
      ["planned","completed"].includes(e.stage) && Date.parse(e.publishedAt) <= now;
  }).sort((a,b)=>Date.parse(b.publishedAt)-Date.parse(a.publishedAt));
  const event = events[0];
  if (!event || event.stage !== "planned") return null;
  const published = Date.parse(event.publishedAt);
  if (now-published > 2*DAY || !["direct-read","relayed-quote"].includes(event.textType)
      || typeof event.quote !== "string") return null;
  return forecast(event.quote,published,event.originalUrl,now);
}

// Fixed public URLs only. Never forward private request headers.
export function planReader(http=fetch,clock=Date.now) {
  let result={unknown:true}, next=0, pending;
  async function refresh() {
    try {
      const read = async (path, parse) => {
        const res = await http("https://tibo.watch/"+path,{redirect:"error",signal:AbortSignal.timeout(8000)});
        if (!res.ok) throw Error("Unavailable feed");
        return parse(res,clock());
      };
      const plan = await read("api/signals",planFromSnapshot)
        .catch(()=>read("feed.xml",planFromFeed));
      result={checked:clock(),plan};
      next=clock()+5*60000;
    } catch {result={unknown:true};next=clock()+60000;}
  }
  return () => {
    if (!pending && clock()>=next) pending=refresh().finally(()=>{pending=null;});
    return result;
  };
}
