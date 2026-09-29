/**
 * The waitlist, as logic (no React, no Supabase client).
 *
 * The table is an insert-only mailbox: anyone may add an address, and
 * nothing client-side may read, change or remove one
 * (supabase/migrations/20260901000300_rls_and_redeem.sql). So this talks
 * to the one endpoint it needs with a plain request — no sign-in client,
 * no session, nothing kept in the browser.
 *
 * Two rules that are about the person, not the code:
 *   - The answer is the same whether the address was new or already on
 *     the list, so the page cannot be used to find out who has signed up.
 *   - Nothing the service says is shown. A failure is one fixed sentence.
 */

export const WAITLIST_TABLE = "waitlist";
/** The longest address a mailbox can have (RFC 5321). */
export const WAITLIST_EMAIL_MAX = 254;
const REQUEST_TIMEOUT_MS = 10_000;

/** The same shape the table's own check enforces: something@something.something, no spaces. */
const EMAIL_SHAPE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function normalizeWaitlistEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Why this address cannot be sent, in words for the person — or null when it can. */
export function waitlistEmailProblem(raw: string): string | null {
  const email = normalizeWaitlistEmail(raw);
  if (email === "") return "Enter your email address.";
  if (email.length > WAITLIST_EMAIL_MAX) return "That address is too long to be an email address.";
  if (!EMAIL_SHAPE.test(email)) return "That doesn't look like an email address — check for a typo.";
  return null;
}

export type WaitlistResult =
  | { ok: true }
  | { ok: false; kind: "invalid" | "unavailable" | "failed"; message: string };

export const WAITLIST_UNAVAILABLE = "The waitlist isn't taking addresses from this page right now.";
export const WAITLIST_FAILED = "That didn't go through. Check your connection and try again in a minute.";

export type WaitlistDeps = {
  supabaseUrl: string | undefined;
  anonKey: string | undefined;
  fetchImpl?: typeof fetch;
};

/**
 * Add one address. `trap` is a field no person can see or reach; a
 * value in it means a script filled the form, and the script is told it
 * worked while nothing is sent.
 */
export async function joinWaitlist(raw: string, trap: string, deps: WaitlistDeps): Promise<WaitlistResult> {
  const problem = waitlistEmailProblem(raw);
  if (problem !== null) return { ok: false, kind: "invalid", message: problem };
  if (trap.trim() !== "") return { ok: true };

  const base = (deps.supabaseUrl ?? "").replace(/\/+$/, "");
  const key = deps.anonKey ?? "";
  if (!/^https:\/\//.test(base) || key === "") {
    return { ok: false, kind: "unavailable", message: WAITLIST_UNAVAILABLE };
  }

  let status: number;
  try {
    const res = await (deps.fetchImpl ?? fetch)(`${base}/rest/v1/${WAITLIST_TABLE}`, {
      method: "POST",
      headers: {
        apikey: key,
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        // Nothing comes back: this page may not read the table, and does not ask to.
        prefer: "return=minimal",
      },
      body: JSON.stringify({ email: normalizeWaitlistEmail(raw) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    status = res.status;
  } catch {
    return { ok: false, kind: "failed", message: WAITLIST_FAILED };
  }

  // 201: added. 409: the address was already there (the table's unique
  // rule) — to the person, the same good news.
  if (status === 201 || status === 409) return { ok: true };
  if (status === 400) {
    return { ok: false, kind: "invalid", message: "That doesn't look like an email address — check for a typo." };
  }
  return { ok: false, kind: "failed", message: WAITLIST_FAILED };
}
