/**
 * The screener-question registry: the long tail of "Additional Questions"
 * that job applications ask beyond the twelve profile fields — availability,
 * education level, closest location, how-did-you-hear, referral, links.
 *
 * Accuracy model (why this is trustworthy):
 *   1. ANSWERS COME ONLY FROM THE OPERATOR'S BANK (screeners.json on
 *      disk). No model ever generates an answer — intelligence is applied
 *      only to MAPPING a page label to a bank key, and even that mapping
 *      must survive deterministic validation.
 *   2. For choice controls the bank answer must literally match one of the
 *      page's options (exact → case-insensitive → registry synonym).
 *      No match ⇒ the field parks for review; nothing is guessed.
 *   3. Per-key policy: sensitive keys (salary, notice period) are
 *      review-only; optional-referral is skip-when-empty; demographics
 *      never route here at all (filtered upstream).
 *   4. Everything filled is re-read from the page by the existing verify
 *      layer — a wrong screener answer fails verification like any other
 *      field and blocks the submit.
 */

export type ScreenerKind = "yes_no" | "option" | "short_text" | "url";

export type ScreenerPolicy =
  | "auto_fill" // safe factual/preference value from the bank
  | "review_required" // always a human decision (e.g. salary)
  | "skip_if_empty"; // fill when the bank has it, silently skip otherwise

export type ScreenerDef = {
  key: string;
  /** Human description — also the ONLY thing the LLM mapper ever sees. */
  description: string;
  kind: ScreenerKind;
  policy: ScreenerPolicy;
  /** Tested against the normalized label (lowercase, collapsed spaces). */
  patterns: RegExp[];
  /**
   * A label matching any of these is NOT this screener even when a
   * pattern hits (#113b, live mastercard 2026-08-31: "Please select date
   * that you will complete your current degree" pattern-matched
   * education_level and "Undergrad" was aimed at a DATE widget).
   */
  excludePatterns?: RegExp[];
  /** Option synonyms: bank answer → acceptable page-option spellings. */
  synonyms?: Record<string, string[]>;
};

/** Yes/No spellings seen across ATSes. */
const YES = ["yes", "y", "true"];
const NO = ["no", "n", "false"];

/**
 * The curated set, from real forms (the Cohere/Ashby intern application is
 * the reference specimen). Order matters: first pattern match wins, so
 * more specific keys sit above generic ones.
 */
export const SCREENER_REGISTRY: ScreenerDef[] = [
  // #228 (operator directive 2026-09-09): consent / acknowledgement /
  // certification questions are always affirmative. These are the
  // applicant agreeing to the employer's own terms — a blank one blocks
  // the submit, and the answer is never in doubt. Sits FIRST so consent
  // phrasing is claimed here before a generic key can take it.
  //
  // The excludes matter more than the patterns: EEO/demographic consent
  // ("I consent to provide my race…") must never be auto-answered, and
  // sponsorship/authorization questions have their own keys with their
  // own (opposite) answers. Demographics are already filtered upstream;
  // this is the second lock on the same door.
  {
    key: "consent_agreement",
    description:
      "Consent, acknowledgement, or certification of the employer's own terms — privacy notice, terms and conditions, background check, or certifying the application is truthful. Always affirmative. NOT demographic self-identification and NOT work authorization.",
    kind: "yes_no",
    policy: "auto_fill",
    patterns: [
      /\bi (consent|agree|acknowledge|certify)\b/,
      /do you (consent|agree|acknowledge)\b/,
      /\bconsent to\b/,
      /\bagree to the\b/,
      /\backnowledge (and )?(agree|accept|understand)/,
      /\bcertify that\b/,
      /terms and conditions/,
      /privacy (policy|notice|statement)/,
    ],
    excludePatterns: [
      // Demographic self-ID consent — sensitive profile or nothing.
      /\b(race|racial|ethnic|gender|sex|pronoun|veteran|disabilit|sexual orientation|transgender)\b/,
      // Authorization/sponsorship own their answers (#227) and invert.
      /\b(sponsor|work authoriz|authorized to work|visa)\b/,
      // Money and dates are never a blanket yes.
      /\b(salary|compensation|pay expectation|notice period)\b/,
    ],
    synonyms: {
      Yes: [
        ...YES,
        "i agree",
        "agree",
        "i consent",
        "consent",
        "i acknowledge",
        "acknowledge",
        "i accept",
        "accept",
        "i certify",
        "certify",
        "i understand",
        "understood",
        "confirmed",
      ],
      No: NO,
    },
  },
  {
    key: "availability_full_time",
    description:
      "Whether the candidate is available for a full-time internship/role for the stated period",
    kind: "yes_no",
    policy: "auto_fill",
    patterns: [
      /available .*full[- ]?time/,
      /full[- ]?time (internship|position|role|co-?op)/,
      /able to work full[- ]?time/,
    ],
    synonyms: { Yes: YES, No: NO },
  },
  // Live 2026-08-14: "Are you legally authorized to work…" was the single
  // most common pre-click refusal (7 of 52 submit runs) — the label had no
  // registry key, so it parked unmapped even though the profile carries
  // work_authorization / requires_sponsorship. These are candidate FACTS
  // (not demographics): bank answer wins, else the profile predictor
  // derives Yes/No, and a choice must still match a page option verbatim.
  {
    key: "requires_sponsorship",
    description:
      "Whether the candidate will now or in the future require visa sponsorship",
    kind: "yes_no",
    policy: "auto_fill",
    patterns: [
      /require .{0,30}sponsorship/,
      /need .{0,30}sponsorship/,
      /sponsorship .{0,30}(now or in the future|to work|for employment)/,
      /visa sponsorship/,
      /now or in the future .{0,40}sponsorship/,
    ],
    excludePatterns: [/\b(expir\w*|end date|valid (until|through)|when does)\b/],
    synonyms: { Yes: YES, No: NO },
  },
  {
    key: "work_authorization",
    description:
      "Whether the candidate is legally authorized to work in the posting's country",
    kind: "yes_no",
    policy: "auto_fill",
    patterns: [
      /legally authorized to work/,
      /authorized to work in the (united states|u ?s|us|country)/,
      /eligible to work in/,
      /legally (eligible|permitted) to work/,
      /work authorization/,
    ],
    // #255b (live Exegy night30): "…when does that work authorization
    // expire?" is a DATE question about a visa, not the yes/no status.
    excludePatterns: [/\b(expir\w*|end date|valid (until|through)|when does)\b/],
    synonyms: { Yes: YES, No: NO },
  },
  {
    key: "education_level",
    description:
      "Current level of education being pursued (Undergrad / Master's / PhD / Bootcamp)",
    kind: "option",
    policy: "auto_fill",
    patterns: [
      /level of education/,
      /current(ly)? (level|degree)/,
      /degree (level|type|you are pursuing)/,
      /education you are pursuing/,
    ],
    // A DATE question about the degree ("date that you will complete
    // your current degree") is graduation timing, not a level (#113b).
    excludePatterns: [/\b(date|when|month|year)\b/],
    synonyms: {
      Undergrad: ["undergrad", "undergraduate", "bachelor", "bachelors", "bachelor's", "bs", "ba"],
      "Master's/MBA": ["master", "masters", "master's", "mba", "ms", "meng", "master's/mba"],
      PhD: ["phd", "doctorate", "doctoral"],
      "Post-Grad Diploma/Bootcamp Program": ["bootcamp", "diploma", "post-grad", "postgrad"],
    },
  },
  {
    key: "closest_location",
    description:
      "Which of the company's listed locations/regions the candidate is closest to or prefers",
    kind: "option",
    policy: "auto_fill",
    patterns: [
      /which location are you (the )?closest to/,
      /closest (office|location|hub)/,
      /preferred (office|location|hub)/,
      /which (office|region) /,
    ],
  },
  {
    key: "how_heard",
    description: "How the candidate heard about this role/company",
    kind: "short_text",
    policy: "auto_fill",
    patterns: [
      /how did you (hear|learn|find out) about/,
      /where did you (hear|find|see) /,
      /source of (this )?application/,
    ],
  },
  {
    key: "referral_name",
    description:
      "Name of the employee who referred the candidate (usually optional)",
    kind: "short_text",
    policy: "skip_if_empty",
    patterns: [
      /referred by .*(employee|someone)/,
      /who referred you/,
      /referr?al('s)? name/,
      /if you were referred/,
    ],
  },
  {
    key: "willing_to_relocate",
    description:
      "Whether the candidate is willing and able to relocate or work on-site for the role (Yes/No). Distinct from remote vs hybrid vs on-site preference.",
    kind: "yes_no",
    policy: "auto_fill",
    patterns: [
      /willing to relocate/,
      /open to relocat/,
      /able to relocate/,
      /able to (work |commute )?on-?site/,
      /willing to work on-?site/,
      /can you work on-?site/,
      /work on-?site in\b/,
      /relocate for (this|the) (role|job|position)/,
    ],
    synonyms: { Yes: YES, No: NO },
  },
  {
    key: "remote_or_onsite",
    description: "Preference between remote, hybrid, and on-site work",
    kind: "option",
    policy: "auto_fill",
    patterns: [
      /remote.*(hybrid|on-?site|in[- ]office)/,
      /work (arrangement|preference|setup)/,
      /prefer to work/,
    ],
    synonyms: {
      Remote: ["remote", "fully remote"],
      Hybrid: ["hybrid"],
      "On-site": ["on-site", "onsite", "in office", "in-office"],
    },
  },
  {
    key: "start_availability",
    description: "Earliest start date / availability to begin",
    kind: "short_text",
    policy: "auto_fill",
    patterns: [
      /(earliest|available) start date/,
      /when (can|could|are) you (start|available)/,
      /date .*available to (start|begin)/,
    ],
  },
  {
    key: "internship_term",
    description:
      "Which internship term/season is being applied for (e.g. Winter 2027, Summer 2026)",
    kind: "option",
    policy: "auto_fill",
    patterns: [
      /which (term|season|semester|co-?op term)/,
      /internship (term|session|cycle)/,
      /(summer|winter|fall|spring) .*term/,
    ],
  },
  {
    key: "hours_per_week",
    description: "Hours per week the candidate can commit",
    kind: "short_text",
    policy: "auto_fill",
    patterns: [/hours per week/, /weekly (hours|availability)/],
  },
  {
    key: "previously_applied_or_worked",
    description:
      "Whether the candidate has previously applied to, worked at, or interned at this company",
    kind: "yes_no",
    policy: "auto_fill",
    patterns: [
      /previously (applied|worked|interned|employed)/,
      /ever (applied|worked|been employed) (at|to|with|for)/,
      /former (employee|intern)/,
      /current or former employee/,
    ],
    synonyms: { Yes: YES, No: NO },
  },
  {
    key: "age_over_18",
    description: "Whether the candidate is at least 18 years old",
    kind: "yes_no",
    policy: "auto_fill",
    // Live Catalent Workday 2026-11-08 (VM lanes): "Are you over the age
    // of 18?" — a required listbox — matched nothing ("over 18" was the
    // only spelling) and the page refused Next on it. Direction-aware on
    // purpose: "under the age of 18" must never take this key's Yes.
    patterns: [
      /(at least|over|older than|minimum age of) (the age of )?(18|eighteen)/,
      /(18|eighteen)\+? (years )?(of age|or older|and older|or over|and over)/,
    ],
    synonyms: { Yes: YES, No: NO },
  },
  {
    key: "non_compete",
    description:
      "Whether the candidate is bound by a non-compete or similar restriction",
    kind: "yes_no",
    policy: "auto_fill",
    patterns: [/non-?compete/, /restrictive covenant/],
    synonyms: { Yes: YES, No: NO },
  },
  {
    key: "government_employment",
    description:
      "Whether the candidate is or was a government official/employee (compliance question)",
    kind: "yes_no",
    policy: "auto_fill",
    patterns: [/government (official|employee|employment)/],
    synonyms: { Yes: YES, No: NO },
  },
  {
    key: "security_clearance",
    description: "Whether the candidate holds a security clearance",
    kind: "yes_no",
    policy: "auto_fill",
    patterns: [/security clearance/],
    synonyms: { Yes: YES, No: NO },
  },
  {
    key: "twitter_url",
    description: "Twitter/X profile URL",
    kind: "url",
    policy: "skip_if_empty",
    patterns: [/twitter/, /\bx (profile|url|handle)/],
  },
  {
    key: "portfolio_url",
    description: "Portfolio / other website URL (when not the profile's website field)",
    kind: "url",
    policy: "skip_if_empty",
    patterns: [/portfolio/, /other website/, /personal site/],
  },
  // ── review-only keys: matched so the review item is SPECIFIC, never filled ──
  {
    key: "salary_expectations",
    description: "Expected salary / compensation expectations",
    kind: "short_text",
    policy: "review_required",
    patterns: [
      /salary (expectation|requirement)/,
      /expected (salary|compensation|pay)/,
      /desired (salary|compensation|pay|rate)/,
      /compensation expectation/,
      /hourly rate/,
    ],
  },
  {
    key: "notice_period",
    description: "Notice period with current employer",
    kind: "short_text",
    policy: "review_required",
    patterns: [/notice period/],
  },
];

/**
 * A promoted custom entry: a question the registry doesn't model, whose
 * answer the operator approved once via the prediction review flow. It
 * matches future forms by EXACT normalized label (no regex authoring) and
 * fills through the same deterministic option-verification as registry
 * keys. Only the promote resolver writes these — the model never does.
 */
export type CustomScreenerEntry = {
  answer: string;
  /** Normalized labels (screenerMatch.normalizeScreenerLabel) this covers. */
  labels: string[];
  promoted_at: string;
};

/** The operator's answers, keyed by registry key. Values are the LITERAL
 *  strings to type/pick — this file is authored by the human, once.
 *  `custom` holds promoted entries from the prediction review flow. */
export type ScreenerAnswerBank = {
  version: 1;
  answers: Record<string, string>;
  custom: Record<string, CustomScreenerEntry>;
};

export class ScreenerBankParseError extends Error {}

const CUSTOM_KEY_RE = /^[a-z0-9_]{2,60}$/;

export function parseScreenerBank(raw: unknown): ScreenerAnswerBank {
  if (typeof raw !== "object" || raw === null) {
    throw new ScreenerBankParseError("screeners.json must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj["version"] !== 1) {
    throw new ScreenerBankParseError('screeners.json needs "version": 1');
  }
  const answers = obj["answers"];
  if (typeof answers !== "object" || answers === null || Array.isArray(answers)) {
    throw new ScreenerBankParseError('screeners.json needs an "answers" object');
  }
  const known = new Set(SCREENER_REGISTRY.map((d) => d.key));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(answers as Record<string, unknown>)) {
    if (!known.has(k)) {
      throw new ScreenerBankParseError(
        `Unknown screener key "${k}" — valid keys: ${[...known].join(", ")}`,
      );
    }
    if (typeof v !== "string") {
      throw new ScreenerBankParseError(`Answer for "${k}" must be a string`);
    }
    out[k] = v;
  }

  const custom: Record<string, CustomScreenerEntry> = {};
  const rawCustom = obj["custom"];
  if (rawCustom !== undefined) {
    if (typeof rawCustom !== "object" || rawCustom === null || Array.isArray(rawCustom)) {
      throw new ScreenerBankParseError('"custom" must be an object when present');
    }
    for (const [k, v] of Object.entries(rawCustom as Record<string, unknown>)) {
      if (!CUSTOM_KEY_RE.test(k)) {
        throw new ScreenerBankParseError(
          `Custom key "${k}" must be snake_case [a-z0-9_], 2-60 chars`,
        );
      }
      if (known.has(k)) {
        throw new ScreenerBankParseError(
          `Custom key "${k}" collides with a registry key — use "answers" for it`,
        );
      }
      const e = v as Partial<CustomScreenerEntry> | null;
      if (
        typeof e !== "object" ||
        e === null ||
        typeof e.answer !== "string" ||
        e.answer.trim() === "" ||
        !Array.isArray(e.labels) ||
        e.labels.length === 0 ||
        !e.labels.every((l) => typeof l === "string" && l.trim() !== "")
      ) {
        throw new ScreenerBankParseError(
          `Custom entry "${k}" needs {answer: string, labels: string[]}`,
        );
      }
      custom[k] = {
        answer: e.answer,
        labels: e.labels.map((l) => l.trim()),
        promoted_at: typeof e.promoted_at === "string" ? e.promoted_at : "",
      };
    }
  }
  return { version: 1, answers: out, custom };
}

export function screenerDef(key: string): ScreenerDef | undefined {
  return SCREENER_REGISTRY.find((d) => d.key === key);
}
