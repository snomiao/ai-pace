import { clientEnv, validBrowserHost } from "./private.ts";
import { browserResult, registeredLocalProfile } from "./browser.ts";

// Fixed command on a signed-in Mac. The profile and read program travel on
// standard input. The local Rechrome connection stays on that Mac.
// Never start Chrome from a headless login or touch the user's other tabs.
const runner = String.raw`
try {
  const {homedir}=require("node:os");
  const {mkdirSync,readFileSync,lstatSync}=require("node:fs");
  const {parseEnv}=require("node:util");
  const HOME=homedir();
  const cwd=HOME+"/.local/state/ai-pace/usage";
  const {profile,args}=JSON.parse(await Bun.stdin.text());
  if (process.platform !== "darwin" || !Bun.spawnSync(["/usr/bin/pgrep","-u",String(process.getuid()),"-x","Google Chrome"],{stdout:"ignore",stderr:"ignore"}).success) process.exit(1);
  // Prefer Rechrome's project-local setting over the legacy home file.
  // An unrelated remote connection must never redirect a pinned slot.
  let RECHROME_URL;
  for (const file of ["/.rechrome/.env.local","/.env.local"]) {
    try {
      const url=parseEnv(readFileSync(HOME+file,"utf8")).RECHROME_URL;
      if (url && ["localhost","127.0.0.1","[::1]"].includes(new URL(url).hostname)) {
        RECHROME_URL=url;
        break;
      }
    } catch {}
  }
  if (!RECHROME_URL) process.exit(1);
  mkdirSync(cwd,{recursive:true,mode:0o700});
  const state=lstatSync(cwd);
  if (!state.isDirectory() || state.uid!==process.getuid() || (state.mode & 0o077)) process.exit(1);
  const env={HOME,PATH:process.env.PATH,RECHROME_URL,RECHROME_PROFILE:profile,RECH_ON:"here"};
  // Reject fuzzy matches, obsolete registrations and ambiguous addresses.
  // The profile list and Chrome metadata stay on the browser host.
  if (profile.includes("@") && args[2]==="run-code") {
    const check=${registeredLocalProfile.toString()};
    const list=Bun.spawnSync(["rech","profile"],{cwd,env,stdin:"ignore",stdout:"pipe",stderr:"ignore",timeout:15000});
    const folders=JSON.parse(readFileSync(HOME+"/Library/Application Support/Google/Chrome/Local State","utf8")).profile?.info_cache;
    if (!list.success || !check(list.stdout.toString(),profile,folders??{})) {
      console.error("Profile unavailable");
      process.exit(1);
    }
  }
  const p=Bun.spawnSync(["rech",...(profile?["--profile",profile]:[]),...args],{cwd,env,stdin:"ignore",stdout:"pipe",stderr:"pipe",timeout:75000});
  const diagnostic=p.stdout.toString()+"\n"+p.stderr.toString();
  if (!p.success && /profile.*does not match|does not match.*profile|no registered profile/i.test(diagnostic)) {
    console.error("Profile unavailable");
  } else if(!p.success && /^(?:the )?browser '[^'\r\n]*' is not open\b/im.test(diagnostic)) {
    console.error("Browser 'session' is not open.");
  }
  if(p.success) await Bun.write(Bun.stdout,p.stdout);
  process.exit(p.success?0:1);
} catch { process.exit(1); }
`;
const quote = (s:string) => "'" + s.replaceAll("'","'\\''") + "'";
const command = "export PATH=\"$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\"; exec bun -e " + quote(runner);
const options = ["-T","-o","BatchMode=yes","-o","StrictHostKeyChecking=yes",
  "-o","ConnectTimeout=8","-o","ForwardAgent=no","-o","ClearAllForwardings=yes"];

export function cliCommand(tool:"codex"|"claude",host:string) {
  if (!validBrowserHost(host)) throw Error("Invalid CLI host");
  return ["ssh",...options,host,tool==="codex"
    ? 'export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; exec codex app-server'
    : 'exec "$HOME/.bun/bin/bun" "$HOME/.local/state/ai-pace/native/claude-status.mjs" --read'];
}

export function cswapCommand(host?:string) {
  if (!host) return ["cswap","list","--json"];
  if (!validBrowserHost(host)) throw Error("Invalid cswap host");
  return ["ssh",...options,host,
    'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; exec cswap list --json'];
}

// During a staged move, inspect the old reader's two loopback snapshots.
// This path does not invoke a browser or open a forwarding port.
export async function peerSnapshot(host:string) {
  if (!validBrowserHost(host)) throw Error("Invalid snapshot host");
  const script = `
    const get = async path => {
      const response = await fetch("http://127.0.0.1:56045/"+path+".json",
        {redirect:"error",signal:AbortSignal.timeout(4000)});
      if (!response.ok) throw Error();
      return response.json();
    };
    const [data,status] = await Promise.all([get("data"),get("status")]);
    await Bun.write(Bun.stdout,JSON.stringify({data,status}));`;
  const cmd = "export PATH=\"$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\"; exec bun -e "+quote(script);
  const child = Bun.spawn(["ssh",...options,host,cmd], {
    env:clientEnv(),stdin:"ignore",stdout:"pipe",stderr:"ignore",timeout:14000
  });
  const [code,out] = await Promise.all([child.exited,new Response(child.stdout).text()]);
  if (code!==0) throw Error("Snapshot unavailable");
  return JSON.parse(out);
}

export function browserSSH(host:string,via?:string) {
  if (!validBrowserHost(host)) throw Error("Invalid browser host");
  if (via!==undefined && (!validBrowserHost(via) || via===host)) throw Error("Invalid browser intermediary");
  const remote = via ? "exec /usr/bin/ssh "+options.join(" ")+" "+quote(host)+" "+quote(command) : command;
  return async (profile:string,args:string[]) => {
    if (!["--isolate=ai-pace","--isolate=ai-pace-credits"].includes(args[0]) || args[1]!=="--raw" ||
        !["run-code","eval","open"].includes(args[2]) ||
        (args[2]==="open" && (args.length!==5 || args[3]!=="about:blank" || args[4]!=="--bg")))
      throw Error("Invalid browser operation");
    const child=Bun.spawn(["ssh",...options,via??host,remote],{
      env:clientEnv(),stdin:"pipe",stdout:"pipe",stderr:"pipe",timeout:via?94000:85000
    });
    child.stdin.write(JSON.stringify({profile,args}));
    child.stdin.end();
    const [code,out,err]=await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
    if (code!==0 && /^Profile unavailable$/m.test(err)) throw Error("Profile unavailable");
    return browserResult(code,out,err);
  };
}
