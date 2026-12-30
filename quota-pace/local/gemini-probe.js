import { browser } from "./collector/browser.ts";
import { HOME as stateDir, privateDir } from "./collector/config.ts";
// Runs in a separate process with the owner's configured browser connection.
// This function executes inside the requested profile. Only pool numbers and
// reset timestamps leave the page, never the page text or account credentials.
export function pools(text) {
  const data = text.replace(/\\+"/g,'"');
  const result = {};
  const pattern = /"poolType"\s*:\s*"([A-Z_]+)"\s*,\s*"percentageUsed"\s*:\s*([\d.]+)\s*,\s*"remainingCredits"\s*:\s*"(\d+)"\s*,\s*"gxu"\s*:\s*\{\s*"windowRefreshesAt"\s*:\s*"([^"]+)"/g;
  for (const [, type, fraction, remaining, stamp] of data.matchAll(pattern)) {
    const tag = type.includes("WEEKLY") ? "week" : type.includes("FIVE_HOUR") ? "short" : null;
    const used = Number(fraction), reset = Date.parse(stamp);
    if (tag && !result[tag] && used >= 0 && used <= 1 && Number.isSafeInteger(Number(remaining)) && reset > 0)
      result[tag] = { used, left:Number(remaining), reset };
  }
  return result;
}

if (import.meta.main) {
  const { USAGE_BROWSER_PROFILE } = process.env;
  const rest = "https://gemini.google.com/robots.txt";
  const query = "async () => {" +
    "if(location.href !== " + JSON.stringify(rest) + ") return {failed:true};" +
    "const res = await fetch('/usage', {signal:AbortSignal.timeout(15000)});" +
    "if(res.status === 401 || new URL(res.url).hostname !== location.hostname) return {signedOut:true};" +
    "if(!res.ok) return {failed:true}; return (" + pools.toString() + ")(await res.text());}";
  try {
    if (!/^[^@\s]+@[^@\s]+$/.test(USAGE_BROWSER_PROFILE)) throw Error();
    privateDir(stateDir);
    const tab = browser("gemini", USAGE_BROWSER_PROFILE);
    await tab.open();
    const data = await tab.evaluate(query);
    if (data?.signedOut) console.log('{"signedOut":true}');
    else if (data?.week || data?.short) console.log(JSON.stringify({ week:data.week, short:data.short }));
    else throw Error();
  } catch { console.log('{"failed":true}'); }
}
