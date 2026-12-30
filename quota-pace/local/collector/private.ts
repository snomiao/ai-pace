import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Allow only SSH aliases or user@host, never command-line options.
export function validBrowserHost(value:unknown): value is string {
  return typeof value==="string" && value.length<=253 &&
    /^(?:[a-z0-9_][a-z0-9_.-]*@)?[a-z0-9][a-z0-9.-]*$/i.test(value);
}

// Do not pass the service environment (including browser credentials) to
// ordinary child processes. Native Windows tools need more than HOME/PATH.
export function clientEnv() {
  const env: Record<string,string> = {HOME:homedir(), PATH:process.env.PATH!};
  const keys = process.platform === "win32" ?
    ["USERPROFILE","SystemRoot","WINDIR","APPDATA","LOCALAPPDATA","ProgramData","ProgramFiles",
      "PATHEXT","COMSPEC","HOMEDRIVE","HOMEPATH","USERNAME","USERDOMAIN","TEMP","TMP"] : ["TMPDIR"];
  for (const key of keys) if (process.env[key]) env[key] = process.env[key]!;
  return env;
}

// Bun's Windows stat mode does not represent the NTFS access list. Restrict
// newly created directories only. An existing permissive ACL is an error.
function windowsACL(path:string, created:boolean) {
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$file = $env:PACE_PATH
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$sid = [Security.Principal.SecurityIdentifier]
if ($env:PACE_CREATED -eq '1') {
  $acl = New-Object Security.AccessControl.DirectorySecurity
  $acl.SetOwner($user)
  $acl.SetAccessRuleProtection($true,$false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
  Set-Acl -LiteralPath $file -AclObject $acl
}
$acl = Get-Acl -LiteralPath $file
if ($acl.GetOwner($sid) -ne $user) { exit 1 }
$rules = $acl.GetAccessRules($true,$true,$sid)
if (!$rules.Count) { exit 1 }
foreach ($rule in $rules) {
  if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference -ne $user) { exit 1 }
}
exit 0`;
  const shell = join(process.env.SystemRoot!,"System32","WindowsPowerShell","v1.0","powershell.exe");
  const result = Bun.spawnSync([shell,"-NoProfile","-NonInteractive","-Command",script],{
    env:{...clientEnv(),PACE_PATH:path,PACE_CREATED:created?"1":"0"},
    stdin:"ignore",stdout:"ignore",stderr:"ignore",timeout:15000
  });
  if (!result.success) throw Error("Owner-only Windows permissions required");
}

export function assertPrivate(path:string, directory=false, created=false) {
  const st=lstatSync(path);
  if (directory ? !st.isDirectory() : !st.isFile()) throw Error("Unexpected private path");
  if (process.platform==="win32") return windowsACL(path,created);
  if (st.uid!==process.getuid!() || st.mode&0o077) throw Error("Owner-only permissions required");
}

export function privateDir(path:string) {
  const created = mkdirSync(path,{recursive:true,mode:0o700}) !== undefined;
  assertPrivate(path,true,created);
}
