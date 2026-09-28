/**
 * Where the engine may attach over CDP: loopback only — the person's own
 * debug Chrome on 127.0.0.1 / localhost / [::1]. There is no setting that
 * widens this; the remote-browser path that once did was removed with the
 * hosted engine (2026-09-28). Called once in serviceSession.ts before
 * `connectOverCDP`.
 */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"]);

export function isLoopbackCdpUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function assertCdpUrlAllowed(url: string): void {
  if (isLoopbackCdpUrl(url)) return;
  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    // unparsable — refuse with the raw text, key material never appears in a hostname
  }
  throw new Error(
    `Refusing to attach to a non-loopback CDP endpoint (${host}): only a browser on this machine may be attached to.`,
  );
}
