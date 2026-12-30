// Standalone Bun statusLine command. Claude's stdin may contain workspace
// and session details. Only the two usage windows ever leave this process.
import {readFileSync,renameSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {randomUUID} from "node:crypto";

export function windows(limits, now) {
  const result=[];
  for (const [name,hours] of [["seven_day",168],["five_hour",5]]) {
    const w=limits?.[name];
    const used=w?.used_percentage, end=w?.resets_at;
    if (Number.isFinite(used) && used>=0 && used<=100 && Number.isFinite(end) &&
        end*1000>now && end*1000<=now+hours*3600000+60000)
      result.push({hours,used,end});
  }
  return result;
}

export function readStatus(file) {
  let value;
  try { value=JSON.parse(readFileSync(file,"utf8")); }
  catch (e) { if (e.code==="ENOENT") return null; throw e; }
  // Also whitelist the data sent back by the SSH reader.
  if (!Number.isFinite(value?.at) || !Array.isArray(value.windows) || value.windows.length>2 ||
      !value.windows.every(w=>[5,168].includes(w?.hours) && Number.isFinite(w.used) && Number.isFinite(w.end)))
    throw Error("Invalid status");
  return {at:value.at,windows:value.windows.map(({hours,used,end})=>({hours,used,end}))};
}

export function capture(input,file,now=Date.now()) {
  const data=windows(input?.rate_limits,now);
  if (!data.length) return "";
  const previous=readStatus(file);
  // Claude redraws the same cached limits on unrelated status changes.
  if (JSON.stringify(data)!==JSON.stringify(previous?.windows)) {
    const tmp=file+"."+randomUUID();
    writeFileSync(tmp,JSON.stringify({at:now,windows:data}),{mode:0o600,flag:"wx"});
    renameSync(tmp,file);
  }
  return data.map(w=>(w.hours===5?"5h ":"Weekly ")+Math.round(w.used)+"%").join(" · ");
}

if (import.meta.main) {
  const file=join(import.meta.dir,"claude-status.json");
  if (Bun.argv[2]==="--read") {
    console.log(JSON.stringify(readStatus(file)));
  } else {
    try { process.stdout.write(capture(await Bun.stdin.json(),file)); }
    catch { /* Status line failures must never interrupt Claude Code. */ }
  }
}
