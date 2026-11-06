/**
 * Operator-supplied EEO / self-ID canonicals — values come only from the
 * encrypted sensitive profile, never the public profile, never a model.
 * One list, imported by the plan builder, the demographic predicate and
 * the approved-plan allowlist (approvedFillPlan re-exports it).
 */
export const SENSITIVE_FILL_CANONICALS: ReadonlySet<string> = new Set([
  "gender_identity",
  "gender",
  "race_ethnicity",
  "sexual_orientation",
  "hispanic_latino",
  "transgender",
  "veteran_status",
  "disability_status",
  "pronouns",
]);

export function isSensitiveCanonical(canonical: string | null | undefined): boolean {
  return typeof canonical === "string" && SENSITIVE_FILL_CANONICALS.has(canonical);
}
