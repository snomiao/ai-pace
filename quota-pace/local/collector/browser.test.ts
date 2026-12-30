import { expect, test } from "bun:test";
import { browser, browserResult, registeredLocalProfile } from "./browser.ts";
import { consoleCredits } from "./console.ts";
import { validBrowserHost } from "./private.ts";
import { browserSSH } from "./ssh.ts";

test("Windows browser selection rejects a stale registration or a similar name",()=>{
  const line=(kind:string,email:string,folder:string,state:string)=>
    kind.padEnd(14)+email.padEnd(31)+"PROFILE NAME".padEnd(22)+folder.padEnd(16)+state+"   local";
  const header=line("TYPE","EMAIL / SELECTOR","FOLDER","CONNECTION");
  const email="demo@example.invalid";
  const folders={"Profile 2":{user_name:email},"Profile 12":{user_name:""}};
  const missing=line("Chrome",email,"Profile 2","Not set up");
  const old=line("Registered",email,"Profile 12","Registered / idle");
  const valid=line("Chrome",email,"Profile 2","Registered / idle");
  for (const body of [missing,old,old+"\n"+missing,valid+"\n"+valid,valid.replace("demo","other")])
    expect(registeredLocalProfile(header+"\n"+body,email,folders)).toBeFalse();
  expect(registeredLocalProfile(valid,email,folders)).toBeFalse();
  expect(registeredLocalProfile(header+"\n"+valid,email,{})).toBeFalse();
  expect(registeredLocalProfile([header,missing,old.replace("Registered","Chrome    ")].join("\n"),email,folders)).toBeFalse();
  expect(registeredLocalProfile(header+"\n"+valid+"\n"+missing,email,folders)).toBeTrue();
  expect(registeredLocalProfile(header+"\r\n"+valid,email.toUpperCase(),folders)).toBeTrue();
  expect(registeredLocalProfile(header+"\n"+valid.replace("Registered / idle","Connected"),email,folders)).toBeTrue();
});

test("a pinned browser host accepts only aliases and rejects arbitrary tabs and commands before SSH", async()=>{
  for (const host of ["browser","user@browser","browser.example.invalid"]) expect(validBrowserHost(host)).toBeTrue();
  for (const host of ["","-a","name with spaces","browser;echo","user@-o","x@y@z"]) {
    expect(()=>browserSSH(host)).toThrow("Invalid browser host");
    expect(()=>browserSSH("browser",host)).toThrow("Invalid browser intermediary");
  }
  expect(()=>browserSSH("browser","browser")).toThrow("Invalid browser intermediary");
  expect(()=>browserResult(1,"","selector does not match a registered profile")).toThrow("Profile unavailable");
  const remote=browserSSH("example.invalid");
  for (const args of [["--raw","eval","1"],["--isolate=ai-pace","--raw","close"],
    ["--isolate=ai-pace","--raw","open","https://example.invalid/","--bg"]]) {
    await expect(remote("",args)).rejects.toThrow("Invalid browser operation");
  }
});

// Execute the actual code sent to rech, with one mocked Playwright page per
// (profile, named session). No Chrome connection or network access in tests.
function fixture() {
  const groups = new Map<string,ReturnType<typeof pageFor>>();
  const opened:string[] = [], visited:string[] = [];
  let redirect = "";
  function pageFor() {
    const page = {
      href:"about:blank", quiet:false, inits:0, count:1,
      context:()=>({pages:()=>Array(page.count)}),
      url:()=>page.href,
      setDefaultTimeout(ms:number) { expect(ms).toBeGreaterThan(0); },
      addInitScript({content}:{content:string}) {
        expect(content).toContain("__paceQuiet");
        page.inits++;
      },
      evaluate(fn:Function) {
        return Function("window","location","return ("+fn.toString()+")()")({__paceQuiet:page.quiet},new URL(page.href));
      },
      goto(url:string) {
        visited.push(url);
        const next = redirect || url;
        redirect = "";
        page.href = next;
        page.quiet = page.inits > 0;
        return {url:()=>next};
      }
    };
    return page;
  }
  async function run(profile:string, args:string[]) {
    const [group,raw,act,body] = args;
    expect(["--isolate=ai-pace","--isolate=ai-pace-credits"]).toContain(group);
    expect(raw).toBe("--raw");
    expect(args.join(" ")).not.toContain("Profile ");
    const key = profile+"-"+group;
    if (act === "open") {
      expect(args.slice(3)).toEqual(["about:blank","--bg"]);
      expect(groups.has(key)).toBeFalse();
      groups.set(key,pageFor());
      opened.push(key);
      return browserResult(0,"","");
    }
    const page = groups.get(key);
    if (!page) return browserResult(1,"","The browser 'session' is not open.");
    if (act === "run-code") return browserResult(0,JSON.stringify(await Function("return ("+body+")")()(page)),"");
    if (act === "eval") {
      const fn = Function("window","location","fetch","return ("+body+")")({__paceQuiet:page.quiet},new URL(page.href),async()=>({ok:false,status:401}));
      return browserResult(0,JSON.stringify(await fn()),"");
    }
    throw Error("Unexpected command "+act);
  }
  return {tab:(site:string,profile="")=>browser(site,profile,run), opened,visited,groups,
    page:()=>[...groups.values()][0],redirect:()=>{redirect="https://login.example.org/";}};
}

test("the dedicated credit tab tolerates removal of the language query and refreshes every poll",async()=>{
  const f=fixture();
  await f.tab("google").open();
  expect(f.opened[0]).toEndWith("--isolate=ai-pace-credits");
  f.page().href="https://one.google.com/ai/activity";
  await f.tab("google").open();
  expect(f.visited).toHaveLength(2);
  f.page().href="https://one.google.com/other";
  await expect(f.tab("google").open()).rejects.toThrow("Cannot open usage page");
});

test("one background group and one mute script per profile across providers and polls",async()=>{
  const f=fixture();
  for (const site of ["gemini","chatgpt","chatgpt","grok","kimi","deepseek"]) await f.tab(site).open();
  expect(f.visited).toEqual(["https://gemini.google.com/robots.txt","https://chatgpt.com/robots.txt",
    "https://grok.com/robots.txt","https://www.kimi.com/robots.txt","https://platform.deepseek.com/favicon.svg"]);
  const home=f.page();
  expect(home.inits).toBe(1);
  await f.tab("chatgpt","Profile 1").open();
  await f.tab("claude","Profile 1").open();
  expect(home.href).toBe("https://platform.deepseek.com/favicon.svg");
  expect(f.groups.size).toBe(2);
  expect(f.opened).toHaveLength(2);
  f.groups.clear();
  await f.tab("gemini").open();
  expect(f.opened).toHaveLength(3);
});

test("a signed-out source leaves the shared tab available and cannot read after a site switch",async()=>{
  const f=fixture(), billing=f.tab("console","Profile 1");
  await expect(consoleCredits(billing,"1")).rejects.toThrow("Signed out");
  const next=f.tab("chatgpt","Profile 1");
  await next.open();
  expect(await next.evaluate("()=>true")).toBeTrue();
  await expect(billing.evaluate("()=>true")).rejects.toThrow("Unexpected page");
  expect(f.opened).toHaveLength(1);
});

test("a redirect leaves the group usable, and a user page or extra tab is never taken over",async()=>{
  const f=fixture();
  f.redirect();
  await expect(f.tab("claude").open()).rejects.toThrow("Cannot open usage page");
  expect(f.page().href).toBe("about:blank");
  await f.tab("kimi").open();
  f.page().href="https://www.kimi.com/settings/subscription";
  await f.tab("kimi").open();
  expect(f.page().href).toBe("https://www.kimi.com/robots.txt");
  f.page().count=2;
  await expect(f.tab("grok").open()).rejects.toThrow();
  f.page().count=1;
  f.page().href="https://example.org/";
  await expect(f.tab("grok").open()).rejects.toThrow();
  expect(f.page().href).toBe("https://example.org/");
  expect(f.opened).toHaveLength(1);
});

test("an ambiguous browser error never creates a second group",async()=>{
  const commands:string[]=[];
  const tab=browser("chatgpt","",async(_profile,args)=>{
    commands.push(args[2]);
    return browserResult(1,"","connection failed");
  });
  await expect(tab.open()).rejects.toThrow("Browser run-code unavailable");
  expect(commands).toEqual(["run-code"]);
});

test("a missing group can be reported on either stream without exposing diagnostics",()=>{
  const notice = "The browser 'session' is not open.\nPrivate diagnostic";
  for (const [out,err] of [[notice,""],["",notice]]) {
    expect(browserResult(1,out,err)).toEqual({ok:false,missing:true,text:""});
  }
  expect(browserResult(0,"true",notice)).toEqual({ok:true,missing:false,text:"true"});
  expect(browserResult(1,"","Profile not open")).toEqual({ok:false,missing:false,text:""});
});
