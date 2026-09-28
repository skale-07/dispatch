/**
 * When the app may look for an update, and when it may restart to install
 * one. Pure, so it is tested without Electron; updater.ts applies it.
 *
 * The rule that matters: an update never interrupts work. While an
 * application is being filled, or the loop the user started is running, a
 * downloaded update waits — it installs when the app is next closed, or
 * when the user asks once the work has stopped.
 */

export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Let the window come up and the first screen settle before using the network. */
export const UPDATE_FIRST_CHECK_DELAY_MS = 30_000;

export type UpdateFeed = { url: string } | { url: null; reason: string };

/**
 * The feed a build may update from. https only, no credentials in the URL,
 * and only in a packaged build: an unpackaged run has nothing to replace.
 */
export function updateFeed(input: { updatesUrl: string; packaged: boolean }): UpdateFeed {
  if (!input.packaged) return { url: null, reason: "not a packaged build" };
  const raw = input.updatesUrl.trim();
  if (raw === "") return { url: null, reason: "this build has no update feed configured" };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { url: null, reason: "the update feed is not a URL" };
  }
  if (parsed.protocol !== "https:") return { url: null, reason: "the update feed must be https" };
  if (parsed.username !== "" || parsed.password !== "") return { url: null, reason: "the update feed must not carry credentials" };
  if (parsed.search !== "" || parsed.hash !== "") return { url: null, reason: "the update feed must be a plain path" };
  return { url: `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}` };
}

export type Busy = {
  /** A run the console started is active. */
  runActive: boolean;
  /** The Gmail step's run is active. */
  tailActive: boolean;
  /** The loop's state: idle | running | paused | stopping | finished. */
  supervisor: string;
};

export type InstallDecision = { allowed: true } | { allowed: false; reason: string };

/** May the app restart now to install what it has downloaded? */
export function mayInstallNow(busy: Busy): InstallDecision {
  if (busy.runActive) return { allowed: false, reason: "an application is being worked on" };
  if (busy.tailActive) return { allowed: false, reason: "outreach drafts are being saved" };
  if (busy.supervisor === "running" || busy.supervisor === "stopping") {
    return { allowed: false, reason: "Dispatch is applying for you" };
  }
  // Paused is the user's own pause between applications: nothing is in flight.
  return { allowed: true };
}

export type UpdateState =
  | { phase: "off"; reason: string }
  | { phase: "idle"; checked_at: string | null }
  | { phase: "checking" }
  | { phase: "downloading"; version: string; percent: number }
  | { phase: "ready"; version: string; waiting_for: string | null }
  | { phase: "failed"; message: string; checked_at: string };

/** A version string as the feed may name it; anything else is not shown or acted on. */
export function isVersion(value: unknown): value is string {
  return typeof value === "string" && /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]{1,40})?$/.test(value);
}

/** What the page is shown of an update error: a sentence, never a path or a stack. */
export function describeUpdateError(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|net::ERR_/i.test(text)) return "the update feed could not be reached";
  if (/\b404\b/.test(text)) return "the update feed has no release yet";
  // A feed kept in a private bucket answers 403 for a file that is not
  // there, so an empty feed and a refusal look the same from here
  // (seen 2026-09-28 against the live, empty feed).
  if (/\b403\b/.test(text)) return "the update feed has no release yet, or refused the request";
  if (/\b401\b/.test(text)) return "the update feed refused the request";
  if (/sha512|checksum|signature/i.test(text)) return "the download did not match what the feed published — it was discarded";
  return "the update could not be checked";
}
