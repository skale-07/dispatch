/**
 * Generic employer application URLs — any company-hosted form.
 *
 * Most employers do not use one of the five hosted ATS products. In the
 * live corpus, 10 of 41 resolved URLs had no supported ATS and every one
 * was a DIFFERENT host (tesla.com, citadel.com, careers.ibm.com,
 * jobs.jobvite.com, jobs.gusto.com, ycombinator.com) — a pure long tail
 * that adding vendors one at a time never catches up with.
 *
 * TRUST MODEL (operator directive 2026-08-13). A URL reaching this
 * validator is not arbitrary input: it came from a JobRight posting the
 * operator queued, was resolved by navigation, and passed the congruence
 * check that verifies the employer's name against the URL's host or path
 * (src/navigation/congruence.ts). That provenance IS the trust decision.
 * This validator therefore does NOT re-litigate it with a host allowlist —
 * it enforces only the two invariants that provenance cannot supply:
 * transport (https) and "not JobRight's own site".
 *
 * Every downstream gate is unchanged: FORM_FILL_ENABLED / SUBMIT_ENABLED,
 * the approved-plan assertion, the essay and demographic non-fill rules,
 * the required-completeness scan, and the uncertain-submission path all
 * apply to a generic host exactly as they do to Greenhouse.
 */

export type GenericUrlValidation = {
  passed: boolean;
  normalizedUrl: string | null;
  warnings: string[];
  failureReason: string | null;
};

/** Query keys that are tracking noise, not application identity. */
const TRACKING_PARAMS = [
  "jr_id",
  "src",
  "source",
  "gh_src",
  "ref",
  "referrer",
  "trackingid",
  "trk",
];

/** Where an apply-by-e-mail link lands (mail clients) and where sign-ins bounce (identity providers) — never an employer form. */
const MAIL_OR_IDENTITY_HOST_RE =
  /(^|\.)(?:workspace\.google\.com|mail\.google\.com|accounts\.google\.com|outlook\.live\.com|outlook\.office\.com|login\.microsoftonline\.com|login\.live\.com|mail\.yahoo\.com|login\.yahoo\.com|mail\.proton\.me|icloud\.com)$/i;

/**
 * Hosts owned by a vendor whose own validator runs BEFORE this one. If
 * such a URL reaches here, that vendor REJECTED it (malformed posting id,
 * wrong path shape) — and a vendor rejection must stay a rejection.
 * Downgrading it to generic would fill a Lever/Ashby form with structural
 * heuristics while the real adapter, with its combobox and typeahead
 * handling, sits unused. Caught by test on first run.
 */
const VENDOR_OWNED_HOSTS = [
  "greenhouse.io",
  "lever.co",
  "ashbyhq.com",
  "workable.com",
  "myworkdayjobs.com",
];

export function validateGenericApplicationUrl(
  raw: string,
): GenericUrlValidation {
  const warnings: string[] = [];
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      passed: false,
      normalizedUrl: null,
      warnings,
      failureReason: "unparseable URL",
    };
  }
  const host = parsed.hostname.toLowerCase();
  // The operator's own machine is not "the network". The employer sandbox
  // (src/sandbox/server.ts) binds 127.0.0.1 so the operator can watch the
  // real pipeline drive a fake employer with their real presets — and a
  // loopback address is unreachable from anywhere else by definition, so
  // the https transport invariant protects nothing there. Loopback ONLY:
  // any other http host is refused exactly as before.
  const isLoopback = isLoopbackHost(host);
  if (isLoopback) {
    warnings.push("loopback host — operator sandbox, not an employer");
  } else if (parsed.protocol !== "https:") {
    return {
      passed: false,
      normalizedUrl: null,
      warnings,
      failureReason: `not https (${parsed.protocol})`,
    };
  }
  if (!isLoopback && (!host || !host.includes("."))) {
    return {
      passed: false,
      normalizedUrl: null,
      warnings,
      failureReason: `not a public hostname (${host || "empty"})`,
    };
  }
  if (/(^|\.)jobright\.ai$/i.test(host)) {
    return {
      passed: false,
      normalizedUrl: null,
      warnings,
      failureReason: "jobright-hosted — the operator's own session, not an employer form",
    };
  }

  const vendorHost = VENDOR_OWNED_HOSTS.find(
    (h) => host === h || host.endsWith(`.${h}`),
  );
  if (vendorHost) {
    return {
      passed: false,
      normalizedUrl: null,
      warnings,
      failureReason: `${vendorHost} is a supported ATS host whose own validator rejected this URL — not downgrading to generic heuristics`,
    };
  }

  const normalized = new URL(parsed.toString());
  normalized.hash = "";
  for (const key of [...normalized.searchParams.keys()]) {
    if (TRACKING_PARAMS.includes(key.toLowerCase()) || /^utm_/i.test(key)) {
      normalized.searchParams.delete(key);
    }
  }
  // VM lanes 2026-11-06 (live Alexion): the apply link JobRight carried was
  // the company HOMEPAGE; the page gate then read a site widget as a
  // 3-field form, the fill "verified" nothing and the row parked
  // AMBIGUOUS_FIELD. A bare host is a homepage or a careers landing page —
  // never an application form; refusing here costs no page and no model
  // call, and the row parks UNSUPPORTED_ATS with the reason named.
  // Live Colony Brands (VM lanes 2026-11-06): the posting's apply link was a
  // mailto:, Chrome handed it to Gmail, and the navigation captured the
  // tab it landed on — workspace.google.com's marketing page — as the
  // employer URL; the fill refused "stored URL is for workspace" and triage
  // reopened navigation, which found the same tab again. A mail client or
  // identity provider is where an apply-by-e-mail link LANDS, never an
  // application form; refused here so the row parks with the reason named
  // instead of looping.
  if (MAIL_OR_IDENTITY_HOST_RE.test(host)) {
    return {
      passed: false,
      normalizedUrl: null,
      warnings,
      failureReason: `${host} is a mail client / identity provider — an apply-by-e-mail link's landing, not an application form`,
    };
  }
  // Live CACI / Radancy (VM lanes 2026-11-06): the posting lives at the
  // bare host with the job in the QUERY — searchcareers.caci.com?pid=…
  // &jr_id=… — and the bare-host refusal below parked it UNSUPPORTED_ATS.
  // A root path whose query names a job id is a posting, not a homepage.
  const idQuery = [...normalized.searchParams.keys()].some((k) =>
    /^(?:pid|jobid|job_id|jid|jr_id|reqid|req_id|requisitionid|postingid|posting_id|id|job|positionid|position_id)$/i.test(k),
  );
  if ((normalized.pathname === "/" || normalized.pathname === "") && !idQuery) {
    return {
      passed: false,
      normalizedUrl: null,
      warnings,
      failureReason: "URL has no path — a company homepage or careers landing page is not an application form",
    };
  }
  return {
    passed: true,
    normalizedUrl: normalized.toString(),
    warnings,
    failureReason: null,
  };
}

/** 127.0.0.1 / localhost / [::1] — the employer sandbox, never an ATS host. */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]";
}

export function isLoopbackUrl(raw: string): boolean {
  try {
    return isLoopbackHost(new URL(raw).hostname);
  } catch {
    return false;
  }
}

/**
 * Same-origin invariance: whatever host the stored employer URL names, the
 * page we mutate must still be on it. This is not an allowlist — it is the
 * one host claim provenance can make, and it is what stops a mid-flow
 * redirect swapping the page under an approved fill plan.
 */
export function isSameEmployerOrigin(
  expectedUrl: string,
  finalUrl: string,
): boolean {
  try {
    const a = new URL(expectedUrl).hostname.toLowerCase();
    const b = new URL(finalUrl).hostname.toLowerCase();
    if (a === b) return true;
    // www.acme.com ⇄ acme.com ⇄ careers.acme.com are the same employer.
    const registrable = (h: string): string => h.split(".").slice(-2).join(".");
    return registrable(a) === registrable(b);
  } catch {
    return false;
  }
}
