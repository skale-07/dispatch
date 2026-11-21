/**
 * Workday page-kind from HTML. Used after portal auth to decide whether
 * fill may plan, or the run is still on a posting/chooser/login wall.
 *
 * HTML-only: hidden wizard nodes in a mashed fixture can look like a
 * wizard. Live Crowe postings do not include My Information fields until
 * after Apply / sign-in.
 */
export type WorkdayPageKind =
  | "posting"
  | "chooser"
  | "auth"
  | "wizard"
  | "unknown";

/**
 * Live Kensho / spgi.wd5 (workday lane, 2026-11-17): the posting read "You
 * applied for this job on September 9, 2026" with a View Application button
 * and no Apply — the run parked NO_APPLICATION_FORM four times in one
 * window. A Workday posting that says the candidate already applied is a
 * finished application, not a form to find.
 */
export function isWorkdayAlreadyApplied(html: string): boolean {
  const h = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<template\b[\s\S]*?<\/template>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .slice(0, 3_000_000);
  return (
    /\byou (?:have )?(?:already )?applied (?:for|to) this (?:job|position|role)\b/i.test(h) ||
    /\byou applied (?:for|to) this (?:job|position|role) on\b/i.test(h) ||
    /\bapplication (?:was )?submitted on\b.{0,40}\bview application\b/i.test(h)
  );
}

export function classifyWorkdayPage(html: string): WorkdayPageKind {
  // Script/template text is not the page: an SPA's own bundle mentions
  // form markup as string literals (a sign-in template kept classifying
  // the POST-sign-in page as auth). Same strip fieldDiscovery does.
  // Strip FIRST, then bound. Live NVIDIA wd5 (VM lanes 2026-11-06): the
  // tenant's branded shell (header, hero images, similar jobs, inline
  // bundles) ran past the old 200k-character cut before the sign-in
  // chooser, so the post-auth page read "unknown" with nothing to fill and
  // the run parked one step from signing in.
  const h = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<template\b[\s\S]*?<\/template>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .slice(0, 3_000_000);
  // AUTH FIRST. Create Account / Sign In is step 1 OF the wizard and
  // renders the same progress bar as My Information — live 2026-08-14
  // (Crowe): the account form was classified "wizard", so the auth branch
  // never ran and the page parked as "nothing to fill". A page asking for
  // a password is an auth page whatever else is drawn around it; the
  // wizard's own steps never ask for one.
  if (
    /<input[^>]+type=["']password["']/i.test(h) ||
    /data-automation-id=["'](?:password|verifyPassword)["']/.test(h)
  ) {
    return "auth";
  }
  // SSO sign-in chooser (TIAA live 2026-08-30): the apply flow renders
  // signInContent — Apple/Google/LinkedIn buttons plus "Sign in with
  // email" — with NO inputs, and the wizard progress bar is ALREADY
  // drawn around it, so this must beat the wizard branch. It is an auth
  // page: portal auth clicks the email path (operator directive
  // 2026-08-30 — never a third-party provider).
  if (
    /data-automation-id=["'](?:signInContent|SignInWithEmailButton)["']/.test(h) ||
    /sign ?in with email/i.test(h)
  ) {
    return "auth";
  }
  if (
    /data-automation-id=["']legalNameSection_firstName["']/.test(h) ||
    /data-automation-id=["']progressBar["']/.test(h)
  ) {
    return "wizard";
  }
  if (
    /data-automation-id=["']applyManually["']/.test(h) ||
    />\s*Apply Manually\s*</i.test(h)
  ) {
    return "chooser";
  }
  if (
    /data-automation-id=["']adventureButton["']/.test(h) ||
    /<(?:a|button)[^>]*>\s*Apply(?: now)?\s*</i.test(h)
  ) {
    return "posting";
  }
  return "unknown";
}
