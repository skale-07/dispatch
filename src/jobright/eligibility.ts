import { z } from "zod";
import type { EducationSelection } from "../candidate/applicationEducation.js";
import { classifyLocation } from "../jobs/locationEligibility.js";
import { judgePostingAge } from "../jobs/postingAge.js";
import { roleFocusVerdict, type RoleFocus } from "../discovery/roleFocus.js";

export type EligibilityCheck = {
  name: string;
  result: boolean;
  evidence: string;
};

export type EligibilityDecision = {
  eligible: boolean;
  checks: EligibilityCheck[];
  warnings: string[];
};

/** The words that make a title an internship; shared with the board discovery's gate. */
export const INTERNSHIP_SIGNAL_RE = /intern|internship|co-?op/i;

export const candidateEligibilityDefaults = {
  graduationYear: 2029,
  graduationMonth: "May",
  seeking: "internship" as const,
  level: "rising_sophomore_undergraduate" as const,
};

const HARD_EXCLUSION_PATTERNS: Array<{ name: string; re: RegExp }> = [
  {
    // Night36 (2026-10-19): the old pattern matched the bare word
    // "master" anywhere, so "pursuing a bachelor's or master's degree"
    // rejected Anduril, Stryker, Fox and PDT Partners in one evening
    // (7 of 17 rejections). Graduate-ONLY wording only: an "only" /
    // "required" / "must be enrolled in" clause around a graduate degree.
    name: "grad_students_only",
    re: /\b(graduate students? only|(?:masters?|ms|m\.s\.|ph\.?d|doctoral|graduate)(?:'s)?(?: (?:students?|candidates?|degree))? (?:only|required)|(?:must be|currently) (?:enrolled|pursuing|a (?:student|candidate)) (?:in |a |an )*(?:masters?|ms|m\.s\.|ph\.?d|doctoral|graduate)(?:'s)? (?:program|degree|student)|current (?:ms|phd) students?)\b/i,
  },
  {
    name: "seniors_only_explicit",
    re: /\b(graduating (in )?(2026|2027)|class of 202[67]|seniors? only)\b/i,
  },
  {
    name: "clearance_required",
    re: /\b(active (ts\/?sci|secret) clearance required|must (hold|have) .*clearance)\b/i,
  },
  {
    name: "years_experience_hard",
    re: /\b(minimum|at least|requires?)\s+([3-9]|[1-9]\d)\+?\s+years?\s+(of\s+)?(professional\s+)?experience\b/i,
  },
];

/**
 * Lightweight eligibility — reject only clear conflicts.
 * Do not rank competitiveness.
 */
export function evaluateEligibility(input: {
  role: string;
  employmentType?: string | null;
  description?: string | null;
  alreadySubmitted?: boolean;
  education?: EducationSelection | null;
  /** Posting location as listed; US-only rule (operator 2026-09-07). */
  location?: string | null;
  /**
   * Operator role focus (2026-11-07): the registry's role / exclude terms.
   * Absent or empty ⇒ no role gate, as before.
   */
  roleFocus?: RoleFocus | null;
  /** Test seam for the posting-age clock (#199). */
  now?: Date;
  /** The posting-age cap in hours; unset = the policy default (24). */
  maxPostingAgeHours?: number;
}): EligibilityDecision {
  const text = [input.role, input.employmentType ?? "", input.description ?? ""]
    .join("\n")
    .trim();
  const checks: EligibilityCheck[] = [];
  const warnings: string[] = [];

  const internship =
    INTERNSHIP_SIGNAL_RE.test(input.role) ||
    INTERNSHIP_SIGNAL_RE.test(input.employmentType ?? "") ||
    /\binternship\b/i.test(input.description ?? "");

  checks.push({
    name: "internship",
    result: internship,
    evidence: internship
      ? `Matched internship signal in role/type: ${input.role}`
      : `No internship signal in role/type: ${input.role}`,
  });

  const excludes2029 =
    /\b(class of 202[0-8]\b|graduat(e|ing) (by|in|before) 202[0-8]|must graduate (in|by) 202[0-8])/i.test(
      text,
    ) && !/2029/.test(text);
  const education = input.education;

  const allowsUndergrad =
    !/\b(ph\.?d|masters? only|graduate students? only)\b/i.test(text) ||
    /\b(bachelor|undergraduate|undergrad)\b/i.test(text);

  checks.push({
    name: "graduation_year",
    result: (!excludes2029 || Boolean(education)) && allowsUndergrad,
    evidence: education ? `Operator-approved ${education.graduation_month} ${education.graduation_year} early graduation: ${education.evidence}` : excludes2029
      ? "Description appears to exclude May 2029 graduates"
      : allowsUndergrad
        ? "No conflicting graduation-year exclusion for May 2029"
        : "Description appears graduate-only",
  });

  // A posting that also names an undergraduate degree accepts undergrads,
  // whatever else it says about graduate programs.
  const undergradAccepted = /\b(bachelor|undergraduate|undergrad|b\.?s\.?|b\.?a\.?)\b/i.test(text);
  for (const pattern of HARD_EXCLUSION_PATTERNS) {
    const raw = text.match(pattern.re);
    const match = pattern.name === "grad_students_only" && raw && undergradAccepted ? null : raw;
    checks.push({
      name: `hard_exclusion:${pattern.name}`,
      result: !match,
      evidence: match
        ? `Matched: ${match[0]}`
        : raw
          ? `Graduate wording ("${raw[0]}") but the posting also accepts undergraduates`
          : "No match",
    });
  }

  checks.push({
    name: "not_already_submitted",
    result: !input.alreadySubmitted,
    evidence: input.alreadySubmitted
      ? "Job already marked submitted"
      : "Not previously submitted",
  });

  // Role focus (operator 2026-11-07: SWE / data science, not finance,
  // consulting, robotics or systems engineering). The TITLE decides — a
  // description mentions every discipline; the title names the job.
  if (input.roleFocus && (input.roleFocus.roleTerms.length > 0 || input.roleFocus.excludeTerms.length > 0)) {
    const focus = roleFocusVerdict(input.role, input.roleFocus);
    checks.push({ name: "role_focus", result: focus.fit, evidence: focus.evidence });
  }

  if (/competitive|highly selective/i.test(text)) {
    warnings.push("Competitive language present — not used as rejection.");
  }

  // Operator directive 2026-09-07 ("US only") after six non-US Stripe
  // postings were submitted. Only a confident non-US read rejects; an
  // unplaceable location passes with a warning so it stays visible.
  const location = classifyLocation(input.location);
  checks.push({
    name: "location_us",
    result: location.verdict !== "non_us",
    evidence: location.evidence,
  });
  if (location.verdict === "unknown" && (input.location ?? "").trim()) {
    warnings.push(`Location not confidently US: ${location.evidence}`);
  }

  // #199 (operator directive 2026-09-08): a posting published more than
  // the cap ago (24h unless POSTING_MAX_AGE_HOURS says otherwise) is not
  // worth applying to. JobRight's "N hours ago" text is read at discovery
  // time, so the posting's age IS that text.
  const age = judgePostingAge({
    descriptionText: input.description ?? null,
    jobCreatedAt: input.now ?? new Date(),
    now: input.now ?? new Date(),
    ...(input.maxPostingAgeHours !== undefined ? { maxAgeHours: input.maxPostingAgeHours } : {}),
  });
  checks.push({
    name: "posting_age",
    result: !age.stale,
    evidence: age.reason,
  });

  const eligible = checks.every((c) => c.result);
  return { eligible, checks, warnings };
}

export const eligibilityDecisionSchema = z.object({
  eligible: z.boolean(),
  checks: z.array(
    z.object({
      name: z.string(),
      result: z.boolean(),
      evidence: z.string(),
    }),
  ),
  warnings: z.array(z.string()),
});
