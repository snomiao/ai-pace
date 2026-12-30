import { existsSync, readFileSync, realpathSync } from "node:fs";
import { assertPrivate } from "./private.ts";
import { join, resolve } from "node:path";
import { atomic, privateDir, readConfig, type Config } from "./config.ts";

// Import into a new, private directory. A final snapshot goes in a second
// directory after the previous writer stops, so an import cannot erase reads.
export function importHistory(from:string, destination:string, profiles:Record<string,string>, extra?:string) {
  const dir=resolve(destination);
  if (existsSync(dir)) throw Error("Use a new state directory");
  const source=JSON.parse(readFileSync(join(from,"config.json"),"utf8"));
  const cfg:Config={profiles,sources:{...source.sources}};
  if (source.messages) cfg.messages={file:resolve(from,source.messages.file),count:source.messages.count};
  for (const name of Object.keys(cfg.sources)) if (/^claude-\d+$/.test(name))
    cfg.sources[name.replace("claude-","console-")]=25;
  if (extra && /^\d{1,2}$/.test(extra)) cfg.sources["gemini-"+extra]??=12;
  const raw=readFileSync(join(from,"history.jsonl"),"utf8");
  const lines=raw.split("\n").filter(Boolean);
  for (const line of lines) {
    const sample=JSON.parse(line);
    if (!Array.isArray(sample.limits) || !Number.isFinite(Date.parse(sample.at))) throw Error("Invalid history");
  }
  const latest=readFileSync(join(from,"latest.json"),"utf8");
  const saved=JSON.parse(latest);
  if (!Object.keys(saved).length || !Object.keys(saved).every(key=>key in cfg.sources && Array.isArray(saved[key].readings)))
    throw Error("Invalid latest snapshot");
  privateDir(dir);
  atomic(join(dir,"config.json"),JSON.stringify(cfg));
  readConfig(dir);
  atomic(join(dir,"history.jsonl"),raw.endsWith("\n")?raw:raw+"\n");
  atomic(join(dir,"latest.json"),latest);
  return {samples:lines.length,imported:Object.keys(saved).length,configured:Object.keys(cfg.sources).length};
}

if (import.meta.main) {
  try {
    const [from,to,selectors]=Bun.argv.slice(2);
    if (!from || !to || !selectors) throw Error();
    assertPrivate(selectors);
    const dest=resolve(to);
    const repo=realpathSync(join(import.meta.dir,"../../.."));
    if (dest.startsWith(repo+"/") || realpathSync(join(dest,"..")).startsWith(repo)) throw Error();
    const result=importHistory(from,dest,JSON.parse(readFileSync(selectors,"utf8")),process.env.QUOTA_PACE_GEMINI_SLOT);
    console.log(JSON.stringify(result));
  } catch {
    console.error("Import failed. Check the source files, private profile map and unused destination outside the repository.");
    process.exitCode=1;
  }
}
