import type { DiscoveredField } from "../ats/adapter.js";
import { getConfig } from "../config/index.js";
import { normalizeFieldLabel } from "./fieldNormalization.js";
import { isSensitiveCanonical } from "./sensitiveCanonicals.js";

export type EssayClassification = {
  field_id: string;
  label: string;
  is_essay: boolean;
  reasons: string[];
  estimated_min_words: number | null;
};

const ESSAY_LABEL_HINTS =
  /why (do )?you (want|are)|cover letter|tell us about|describe|essay|statement of|motivation|what interests you|additional information|anything else/i;

/** "If you said yes above, tell us about X" is a follow-up, not a cover letter. */
/**
 * A Yes/No disclosure rendered as a textarea — "Have you executed any
 * agreement … (e.g. non-compete)? If yes, please explain. If no, type
 * N/A." — is a screener question, not an essay prompt. Night36 (National
 * Life / Greenhouse, 2026-10-19): two such required textareas were
 * skip_essay'd on every plan and the submit gate refused them unanswered,
 * while the bank held the non-compete answer all along.
 */
export function isYesNoDisclosureQuestion(label: string): boolean {
  const l = label.trim();
  return (
    /^(?:have|has|are|is|do|does|did|were|was|will|would|can|could)\s+(?:you|anyone|any|there|your)\b/i.test(l) &&
    /\bif\s+(?:yes|no|so|not)\b/i.test(l)
  );
}

/** The label itself asks for a literal N/A when the answer is No. */
export function labelAsksForNaOnNo(label: string): boolean {
  return /\b(?:type|enter|write|put|indicate|respond(?:\s+with)?|answer(?:\s+with)?)\s+["'“”]?n\s*\/?\s*a["'“”]?/i.test(label);
}

export function isConditionalYesFollowUp(label: string): boolean {
  // "If yes, select your most recent proprietary trading firm experience"
  // (live DV Trading 2026-08-30) — the submit-path re-plan predicted "N/A"
  // for it and the combobox refused; the parent had just been answered No.
  return /^if (?:you (?:said|answered|selected|responded|chose) )?(?:["“]?yes["”]?)\b/i.test(label.trim());
}

/**
 * Hard-stop gate for inspection → ESSAY_REQUIRED. Off by default (see
 * ESSAY_REQUIRED_GATE_ENABLED): heuristics false-positive too often on
 * voluntary demographic combobox labels.
 */
export function isEssayRequiredGateEnabled(): boolean {
  return getConfig().essayRequiredGateEnabled;
}

/**
 * Heuristic essay detector. Used for proposed-plan SKIP and optional
 * hard-stop when {@link isEssayRequiredGateEnabled} (default off).
 * Flags long textareas / high minlength / essay-ish labels.
 */
export function classifyEssayFields(fields: DiscoveredField[]): EssayClassification[] {
  return fields.map((f) => {
    const reasons: string[] = [];
    let isEssay = false;
    let estimatedMin: number | null = null;

    // File uploads (resume/cover) are not free-text essays
    if (f.type === "file") {
      return {
        field_id: f.id,
        label: f.label,
        is_essay: false,
        reasons: [],
        estimated_min_words: null,
      };
    }

    // EEO / self-ID selects often say "How would you describe your gender…".
    // That must not hit the "describe" essay hint before demographics handling.
    if (isDemographicsField(f)) {
      return {
        field_id: f.id,
        label: f.label,
        is_essay: false,
        reasons: [],
        estimated_min_words: null,
      };
    }

    if (f.type === "textarea") {
      reasons.push("textarea");
      isEssay = true;
    }
    if (f.maxLength && f.maxLength >= 500) {
      reasons.push(`maxLength>=500 (${f.maxLength})`);
      isEssay = true;
    }
    if (f.minLength && f.minLength >= 100) {
      reasons.push(`minLength>=100 (${f.minLength})`);
      estimatedMin = Math.ceil(f.minLength / 5);
      isEssay = true;
    }
    if (ESSAY_LABEL_HINTS.test(f.label)) {
      reasons.push("essay-like label");
      isEssay = true;
    }
    // A one-line <input> is a screener, even if the label says "describe".
    // "Describe your debugging spirit animal in one word" is not a cover letter.
    if (f.type === "text" && !f.minLength && (!f.maxLength || f.maxLength < 200)) {
      isEssay = false;
      reasons.length = 0;
    }
    if (isConditionalYesFollowUp(f.label)) {
      isEssay = false;
      reasons.length = 0;
    }
    // Select/radio/checkbox are never essays
    if (f.type === "select" || f.type === "radio" || f.type === "checkbox" || f.type === "date") {
      isEssay = false;
      reasons.length = 0;
    }

    if (isEssay && estimatedMin === null) {
      estimatedMin = 50;
    }

    return {
      field_id: f.id,
      label: f.label,
      is_essay: isEssay,
      reasons,
      estimated_min_words: isEssay ? estimatedMin : null,
    };
  });
}

export function essayFieldsOnly(fields: DiscoveredField[]): EssayClassification[] {
  return classifyEssayFields(fields).filter((c) => c.is_essay);
}

export function isDemographicsField(field: DiscoveredField & { canonical_field?: string | null }): boolean {
  // Live Point72 / Greenhouse (VM lanes 2026-11-06): "Have you served in the
  // military?" maps to veteran_status, but its label names no self-ID word,
  // so the label-only reading below said "not demographic" — the mapping
  // was then released against the PUBLIC profile (which never holds it)
  // and the required question stayed unanswered on five rows. A field
  // mapped to a sensitive canonical IS the demographic question.
  if (isSensitiveCanonical(field.canonical_field)) return true;
  // #261 (live Palantir/Lever night30): the disability self-ID form's
  // SIGNATURE controls (eeo[disabilitySignature], …SignatureDate) appear
  // once the disability answer is given and are required. They carry no
  // demographic value — the applicant's name and the date they sign — so
  // they are not deferred to the sensitive-profile path (which has no value
  // for them and left the form unsubmittable).
  if (/signature/i.test(`${field.name ?? ""} ${field.inputId ?? ""} ${field.id ?? ""}`)) {
    return false;
  }
  // Live Intel Workday 2026-09-15 (e52e2060): Workday's CC-305 page puts
  // the signature line under selfIdentifiedDisabilityData--name /
  // --dateSignedOn / --employeeId — ids that CONTAIN "disability" while
  // holding no demographic value at all. Deferred to the sensitive path
  // they stayed empty and the wizard refused Next on two runs.
  if (
    /selfIdentifiedDisabilityData--(?:name|dateSignedOn|employeeId)\b|dateSignedOn/i.test(
      `${field.name ?? ""} ${field.inputId ?? ""} ${field.id ?? ""}`,
    )
  ) {
    return false;
  }
  // Night35 (live Palantir/Lever, 2026-10-11): "Which university are you
  // currently attending or did you last attend?" — a REQUIRED school select
  // — was deferred to the sensitive-profile path (its hundreds of options,
  // concatenated below, carry words the regex reads as self-ID) and the
  // submit was refused "1 required question(s) unanswered". A question
  // about the school, college or university is an education fact, never
  // a demographic, unless its own label names one.
  const labelOnly = normalizeFieldLabel(field.label);
  if (
    /\b(?:university|college|school|institution)\b/.test(labelOnly) &&
    !/gender|race|ethnic|veteran|disabilit|disabled|hispanic|latino|transgender|sexual orientation|pronouns?\b/.test(labelOnly)
  ) {
    return false;
  }
  // Live HP Workday 2026-11-06 (VM lanes): "How Did You Hear About Us?" —
  // mapped to how_heard, REQUIRED, 77 options naming diversity job boards
  // — was deferred to the sensitive-profile path by the option read below
  // and the page refused Next on it. A field already mapped to a PUBLIC
  // canonical is understood: its own label, name and id may still call it
  // demographic, its option list never does.
  const ownText = `${field.label} ${field.name ?? ""} ${field.inputId ?? ""} ${field.id ?? ""}`;
  if (field.canonical_field && !isSensitiveCanonical(field.canonical_field)) {
    return DEMOGRAPHIC_WORDS_RE.test(normalizeFieldLabel(ownText));
  }
  // The OPTIONS say what a boilerplate label hides ("Please check one of
  // the boxes below:" → "Yes, I have a disability…"; live Intel 2026-09-15).
  const optionText = (field.options ?? []).join(" ");
  const n = normalizeFieldLabel(`${ownText} ${optionText}`);
  return DEMOGRAPHIC_WORDS_RE.test(n);
}

// pronouns?\b, not bare "pronoun": Sierra's live "Name pronounciation"
// (sic) question contains the substring and was deferred to the
// demographics policy path — a phonetic-spelling screener is not an
// EEO field (2026-09-01, #118).
// "disabled": UKG live 2026-09-01 (#144) names the ADA self-ID radio
// group AreYouDisabled while its visible label is the boilerplate
// "Please choose one of the options below" — the question reached the
// predict tier (it produced nothing, but demographics must never take
// that path). camelCase names survive normalization concatenated, so
// substring, not \b.
const DEMOGRAPHIC_WORDS_RE =
  /gender|race|ethnicity|veteran|disabilit|disabled|hispanic|latino|transgender|eeo|equal opportunity|decline to (self-)?identify|sexual orientation|pronouns?\b/;
