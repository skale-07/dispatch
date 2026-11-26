import { normalizeFieldLabel } from "./fieldNormalization.js";

function decodeBasicHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/gi, "&")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'");
}

/**
 * Application-process consent: terms / privacy / "I certify this is true".
 * Checking these is inherent in submitting. Marketing opt-ins, EEO, and
 * unlabeled Lever card checkboxes are not this.
 *
 * Live evidence (Lever 1786324702240): `consent[marketing]` must stay
 * skipped; unlabeled `cards[uuid][fieldN]` has no terms text to match.
 */
export const APPLICATION_CONSENT_PREFIX = "application_consent";

const MARKETING_RE =
  /market(ing)?|newsletter|job alerts?|sms|text message|promotional|future opportunit/;

// Live Veeva / Lever (VM lanes 2026-11-25): a REQUIRED one-box card —
// "Stay Connected … add no-reply@hire.lever.co to your safe sender list" with
// the box itself reading "I understand that next steps will be sent via
// email and I have marked the sender address above as safe." — planned
// "No answer-alias mapping" and the submit was withheld on it. A "safe
// sender" acknowledgement is application consent like "I agree" (#228:
// always affirmative).
const CONSENT_RE =
  /privacy( policy)?|terms\s*((of\s+(service|use|condition))|(&|and)?\s*conditions)|i agree|i acknowledge|i certify|i confirm|acknowledge|safe sender|notice at collection|personal data|true and complete|information (is|provided) (true|accurate)|data processing|gdpr/;

// "I understand / I have read / I am aware …" is consent only when it is
// about the APPLICATION PROCESS (how the employer will reach the candidate,
// their data, the terms). The same opener on a ROLE requirement — "I
// understand this position requires me to work on-site", "I am aware this
// role requires a clearance" — is a question the operator answers from the
// bank (greenhouse on-site acknowledgement), never ticked by default.
const PROCESS_ACK_RE =
  /\b(i understand|i have read|i am aware|i acknowledge)\b[^.?]{0,160}\b(e-?mail|sender|communicat|notif|status update|next steps|spam|junk|inbox|privacy|personal data|terms|policy|data)\b/;

export function isApplicationConsentField(field: {
  type: string;
  label: string;
  name?: string | null;
  inputId?: string | null;
  /**
   * The box's own text when discovery keeps it apart from the question
   * (Lever cards: question label + one "alternative" span). Only a lone
   * option counts — a choice group whose options happen to say "I
   * understand" is a question, not an acknowledgement.
   */
  options?: readonly string[] | null;
}): boolean {
  if (field.type !== "checkbox") return false;
  const ownText = field.options?.length === 1 ? (field.options[0] ?? "") : "";
  const n = normalizeFieldLabel(
    decodeBasicHtmlEntities(
      `${field.label} ${ownText} ${field.name ?? ""} ${field.inputId ?? ""}`,
    ),
  );
  if (n.length < 8) return false;
  if (MARKETING_RE.test(n)) return false;
  return CONSENT_RE.test(n) || PROCESS_ACK_RE.test(n);
}

export function consentCanonicalFor(fieldId: string): string {
  return `${APPLICATION_CONSENT_PREFIX}:${fieldId}`;
}

export function isConsentCanonical(
  canonical: string | null | undefined,
): boolean {
  if (!canonical) return false;
  return (
    canonical === APPLICATION_CONSENT_PREFIX ||
    canonical.startsWith(`${APPLICATION_CONSENT_PREFIX}:`)
  );
}

/**
 * VM lanes 2026-11-06 (live Point72 / Greenhouse): a REQUIRED "Privacy *"
 * combobox — the privacy acknowledgement as a pick list instead of a
 * checkbox — stayed unanswered and the submit was withheld. The same
 * consent wording on a select / radio is answered with the page's OWN
 * agree-shaped option, verbatim; nothing is invented. Marketing opt-ins
 * are still never touched. Returns the option label, or null.
 */
const AGREE_OPTION_RE =
  /^(?:i\s+)?(?:agree|accept|acknowledge|consent|confirm|have read|understand)\b|^yes\b/i;
const PLACEHOLDER_OPTION_RE = /^(?:-+|select|choose|please (?:select|choose))\b/i;

export function consentOptionFor(field: {
  type: string;
  label: string;
  name?: string | null;
  inputId?: string | null;
  options?: readonly string[] | null;
}): string | null {
  if (field.type !== "select" && field.type !== "radio" && field.type !== "combobox" && field.type !== "text") return null;
  const n = normalizeFieldLabel(
    decodeBasicHtmlEntities(`${field.label} ${field.name ?? ""} ${field.inputId ?? ""}`),
  );
  if (n.length < 4 || MARKETING_RE.test(n) || !CONSENT_RE.test(n)) return null;
  const options = (field.options ?? []).map((o) => o.trim()).filter((o) => o && !PLACEHOLDER_OPTION_RE.test(o));
  if (options.length === 0) {
    // Live Point72 / Greenhouse (VM lanes 2026-11-06): the "Privacy *"
    // combobox is discovered as a text input and its options were not
    // harvested before planning. The plan carries the agreement in plain
    // words; the fill side's option picker matches it to the page's own
    // agree-shaped option (consentAgreeOption) or refuses by name — a
    // true text box gets the same two words, which IS the acknowledgement.
    return field.type === "radio" ? null : "I agree";
  }
  // A yes/no shaped list answers yes; a list of statements picks the agreeing one.
  return options.find((o) => AGREE_OPTION_RE.test(o)) ?? null;
}

/** The page's own agree-shaped option for a planned "I agree" (null = none offered). */
export function consentAgreeOption(options: readonly string[]): string | null {
  const real = options.map((o) => o.trim()).filter((o) => o && !PLACEHOLDER_OPTION_RE.test(o));
  return real.find((o) => AGREE_OPTION_RE.test(o)) ?? null;
}
