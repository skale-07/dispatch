/**
 * Which ATS families a build will apply through at all.
 *
 * Unset (a repo checkout) means every family the pipeline knows, generic
 * included. The desktop build names the families it fills comfortably
 * (operator, 2026-10-03: "for the first deployment, only Greenhouse,
 * Lever, Workday and the others it can apply through comfortably"); a
 * posting on any other ATS is marked UNSUPPORTED_ATS before a page is
 * opened or a model call is paid for, with no review item — nothing a
 * person can do about it in this release.
 *
 * A name that is not a family is refused at parse: a typo must not quietly
 * widen the list to everything.
 */

export const ATS_FAMILIES = ["greenhouse", "lever", "ashby", "workable", "workday", "generic"] as const;
export type AtsFamily = (typeof ATS_FAMILIES)[number];

/** The desktop build's list: the families with a deterministic filler proven live or on fixtures. */
export const DESKTOP_ATS_ALLOWLIST: readonly AtsFamily[] = ["greenhouse", "lever", "ashby", "workday"];

export function parseAtsAllowlist(raw: string | undefined): ReadonlySet<AtsFamily> | undefined {
  const text = (raw ?? "").trim();
  if (text === "") return undefined;
  const names = text
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  const bad = names.filter((n) => !(ATS_FAMILIES as readonly string[]).includes(n));
  if (bad.length > 0) {
    throw new Error(`ATS_ALLOWLIST names an ATS family this build does not know: ${bad.join(", ")} (known: ${ATS_FAMILIES.join(", ")})`);
  }
  if (names.length === 0) return undefined;
  return new Set(names as AtsFamily[]);
}

const ATS_DISPLAY_NAMES: Record<AtsFamily, string> = {
  greenhouse: "Greenhouse",
  lever: "Lever",
  ashby: "Ashby",
  workable: "Workable",
  workday: "Workday",
  generic: "company-hosted forms",
};

/** "Greenhouse, Lever, Ashby and Workday" — the list as a person reads it. */
export function describeAtsFamilies(families: Iterable<AtsFamily>): string {
  const names = [...families].map((f) => ATS_DISPLAY_NAMES[f]);
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** No list ⇒ everything is allowed. */
export function atsAllowed(allowlist: ReadonlySet<AtsFamily> | undefined, ats: string): boolean {
  return allowlist === undefined || allowlist.has(ats as AtsFamily);
}
