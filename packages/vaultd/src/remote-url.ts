/**
 * Where a git push URL leads, for the gateway's host and path checks (finding F6). The runtime's
 * git tool reads the same grammar (`parsePushUrl`); both are tested against one table of URLs, and
 * vaultd does not trust the tool's reading: it parses what the receipt binds.
 */
export type RemoteTarget = { kind: "network"; host: string } | { kind: "local"; path: string };

const NETWORK_SCHEMES = new Set(["https", "http", "ssh", "git", "git+ssh", "ssh+git"]);

/** Credentials, `ext::`, unknown schemes, relative paths and odd characters yield `undefined`. */
export function parseRemoteUrl(url: string): RemoteTarget | undefined {
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (url.length === 0 || url.length > 2048 || /[\u0000-\u001f\u007f]/.test(url)) return undefined;
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url);
  if (m) {
    const scheme = (m[1] as string).toLowerCase();
    // An empty authority (`https:///x`) is read by the URL parser as host `x`: refuse it instead.
    if (scheme !== "file" && url.slice(m[0].length).startsWith("/")) return undefined;
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return undefined;
    }
    if (scheme === "file") {
      if (u.hostname !== "") return undefined;
      try {
        return { kind: "local", path: decodeURIComponent(u.pathname) };
      } catch {
        return undefined;
      }
    }
    // A password in a URL is a secret that must not travel in a call, a card or a log.
    if (!NETWORK_SCHEMES.has(scheme) || u.password !== "" || u.hostname === "") return undefined;
    return { kind: "network", host: u.hostname.toLowerCase() };
  }
  if (url.startsWith("/")) return { kind: "local", path: url };
  // `host:path` and `user@host:path`, which git reads as ssh. `ext::` is a transport helper.
  const scp = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9][A-Za-z0-9.-]*):(?![:/]\/|:)(.+)$/.exec(url);
  return scp?.[1] ? { kind: "network", host: scp[1].toLowerCase() } : undefined;
}
