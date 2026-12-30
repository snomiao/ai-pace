// Shared by the two private loopback services. Tailscale Serve asserts
// the original Host and login. A missing or tagged owner fails closed.
export function tailnetOwner() {
  const status = Bun.spawnSync(["tailscale", "status", "--json"], { stderr:"ignore", timeout:15000 });
  if (!status.success) throw Error("Tailscale status unavailable");
  const { Self, User, BackendState } = JSON.parse(status.stdout.toString());
  const host = Self?.DNSName?.replace(/\.$/, "");
  const login = User?.[Self?.UserID]?.LoginName;
  if (BackendState !== "Running" || !host || !login || Self.Tags?.length) {
    throw Error("A signed-in, untagged Tailscale device is required");
  }
  return { host, login };
}

export function privateOrigin(req, port, owner) {
  const host = req.headers.get("Host");
  if (host === "127.0.0.1:" + port && !req.headers.has("X-Forwarded-For") &&
      !req.headers.has("Tailscale-User-Login")) return "http://" + host;
  if (owner && host === owner.host && req.headers.get("Tailscale-User-Login") === owner.login)
    return "https://" + host;
  return null;
}
