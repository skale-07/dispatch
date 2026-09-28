/**
 * What the window may load, open and call. Pure, so it is tested without
 * Electron; window.ts and index.ts apply it.
 */

/** Only https, and only handed to the OS browser — never opened in the app. */
export function isExternalLinkAllowed(raw: string): boolean {
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}

export function sameOrigin(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    return left.protocol.startsWith("http") && left.origin === right.origin;
  } catch {
    return false;
  }
}

/**
 * The site's policy (deploy/aws/response-headers.json) with connect-src
 * narrowed to what this build talks to. Nothing may be framed.
 *
 * font-src allows data: because the bundle inlines a small face as a data
 * URI; without it the running app refused that font (seen 2026-09-28). A
 * data: font cannot run code or reach the network.
 */
export function contentSecurityPolicy(connectOrigins: string[]): string {
  const extra = connectOrigins
    .filter((o) => /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o))
    .flatMap((o) => [o, o.replace(/^https:/i, "wss:")]);
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    `connect-src ${["'self'", ...extra].join(" ")}`,
    "frame-src 'none'",
    "form-action 'self'",
    "base-uri 'self'",
    "object-src 'none'",
  ].join("; ");
}
