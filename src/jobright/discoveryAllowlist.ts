import { atsAllowed, describeAtsFamilies, type AtsFamily } from "../ats/shared/atsAllowlist.js";
import { detectAtsFromUrl } from "../ats/shared/urlValidationDispatch.js";
import { looksLikeApplicationUrl, selectCandidateApplyLinks } from "../navigation/candidateLinks.js";

/**
 * The ATS allowlist, applied at DISCOVERY from the apply link the JobRight
 * detail page already carries (night35, 2026-10-11: three of the first five
 * loop cycles discovered a card, opened its page, navigated to the employer
 * and only then refused it as "generic not in this build's ATS allowlist" —
 * about 100 s and a feed read each, for a posting this build will never
 * apply to).
 *
 * Same evidence the navigation's phase A uses (its anchor_href resolution
 * is what later named those postings generic), same selection and the same
 * family detector, read off the page the discovery already opens for the
 * requirements. Pure: the caller passes the hrefs and the allowlist.
 *
 *   allowed  — the best apply-shaped link is a family the build applies to
 *   outside  — it is a family the build refuses: filter now, by name
 *   unknown  — no apply-shaped link on the page: the navigation decides
 *              later (its Apply click is stronger provenance)
 *
 * No allowlist (a checkout) ⇒ always allowed, so nothing changes there.
 */
export type DiscoveryAllowlistVerdict =
  | { verdict: "allowed"; href: string; ats: string }
  | { verdict: "outside"; href: string; ats: string; reason: string }
  | { verdict: "unknown"; href: null; ats: null };

export function judgeApplyLinkAgainstAllowlist(
  hrefs: readonly string[],
  allowlist: ReadonlySet<AtsFamily> | undefined,
): DiscoveryAllowlistVerdict {
  const candidates = selectCandidateApplyLinks([...hrefs], hrefs.length).filter((href) =>
    looksLikeApplicationUrl(href),
  );
  const href = candidates[0];
  if (href === undefined) return { verdict: "unknown", href: null, ats: null };
  const ats = detectAtsFromUrl(href).ats ?? "generic";
  if (atsAllowed(allowlist, ats)) return { verdict: "allowed", href, ats };
  let host = href;
  try {
    host = new URL(href).hostname;
  } catch {
    // keep the raw href
  }
  return {
    verdict: "outside",
    href,
    ats,
    reason: `apply link ${host} is ${ats} — not in this build's ATS allowlist (${describeAtsFamilies(allowlist ?? [])})`,
  };
}
