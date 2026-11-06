/**
 * Deterministic screener resolution: label → registry key → bank answer →
 * (for choice controls) literal page option. Every step is conservative:
 * no pattern hit ⇒ no match; bank empty ⇒ policy decides skip-or-review;
 * no option match ⇒ review. The LLM assist (screenerLlmMap.ts) can supply
 * the label→key step for labels the patterns miss, but the answer and the
 * option-verification below are ALWAYS this deterministic path.
 */
import {
  SCREENER_REGISTRY,
  screenerDef,
  type ScreenerAnswerBank,
  type ScreenerDef,
} from "./screeners.js";
import type { PublicProfile } from "./publicProfile.js";
import {
  PREDICTION_OPTION_ALIASES,
  predictScreenerAnswer,
} from "./screenerPredict.js";

export function normalizeScreenerLabel(label: string): string {
  return label
    .toLowerCase()
    .replace(/\(.*?\)/g, " ") // "(Optional) If you were referred…" — parentheticals out
    .replace(/[^a-z0-9\s'/-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function matchScreenerKey(label: string): ScreenerDef | null {
  const norm = normalizeScreenerLabel(label);
  if (!norm) return null;
  for (const def of SCREENER_REGISTRY) {
    if (!def.patterns.some((p) => p.test(norm))) continue;
    if (def.excludePatterns?.some((p) => p.test(norm))) continue;
    return def;
  }
  return null;
}

export type ScreenerResolution =
  | {
      status: "fill";
      key: string;
      value: string;
      basis:
        | "exact_option"
        | "ci_option"
        | "synonym_option"
        | "free_text"
        | "profile_derived"
        /**
         * A held answer placed onto the page's option list by the model,
         * validated verbatim against that list (screenerOptionSelect.ts).
         * The model chooses; it never authors the value.
         */
        | "llm_option"
        /**
         * Plan-time predict (`SCREENER_PREDICT_LLM_ENABLED`): option
         * answers matched the page verbatim, or free-text appeared in
         * about-me / profile facts. Never promoted into screeners.json.
         */
        | "llm_predict"
        /**
         * The form's OWN "not listed" escape hatch, taken because the
         * candidate's real answer is genuinely absent from a scraped closed
         * option list. The value is that option verbatim; the real answer
         * follows into whatever text box the form reveals next.
         */
        | "other_option";
      /** Model or matcher one-liner — shown in the sandbox / plan reason. */
      rationale?: string;
    }
  | { status: "skip"; key: string; reason: string }
  | { status: "review"; key: string; reason: string };

function normOpt(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Closed Yes/No lists, ignoring "Select..." placeholders. */
export function isYesNoOptionList(options: string[] | undefined): boolean {
  if (!options || options.length === 0) return false;
  const meaningful = options.filter(
    (o) => o.trim() !== "" && !/^select/i.test(o.trim()),
  );
  if (meaningful.length === 0 || meaningful.length > 4) return false;
  const norms = meaningful.map(normOpt);
  const hasYes = norms.some((n) => n === "yes" || n.startsWith("yes "));
  const hasNo = norms.some((n) => n === "no" || n.startsWith("no "));
  return hasYes && hasNo;
}

export function pickYesOption(options: string[]): string | null {
  const yeses = options.filter((o) => {
    const n = normOpt(o);
    return n === "yes" || n.startsWith("yes ");
  });
  return yeses.length === 1 ? yeses[0]! : null;
}

/**
 * LLM label→key (and its cache) must not bind a preference key onto a
 * Yes/No ability question. Live 2026-08-16: "able to work on-site?" was
 * mapped to remote_or_onsite, then option-select turned "Remote" into "No".
 */
export function screenerKeyFitsField(
  key: string,
  field: { label: string; options?: string[] | undefined },
): boolean {
  if (key === "remote_or_onsite") {
    if (isYesNoOptionList(field.options)) return false;
    const n = normalizeScreenerLabel(field.label);
    if (/able to (work |commute )?on-?site|willing to relocate|able to relocate/.test(n)) {
      return false;
    }
  }
  return true;
}

/**
 * Resolve the literal option to select for a choice control. Exact →
 * case-insensitive → registry synonyms. Never a fuzzy or first-option
 * fallback: the polarity lesson (a "No" matching "Now" class of bug)
 * says a choice either matches provably or parks.
 */
export function resolveOptionValue(
  def: ScreenerDef,
  bankAnswer: string,
  options: string[],
  extraSynonyms?: string[],
): { value: string; basis: "exact_option" | "ci_option" | "synonym_option" } | null {
  const exact = options.find((o) => o === bankAnswer);
  if (exact !== undefined) return { value: exact, basis: "exact_option" };

  const ci = options.filter((o) => normOpt(o) === normOpt(bankAnswer));
  if (ci.length === 1) return { value: ci[0]!, basis: "ci_option" };

  const synonyms = [
    ...(def.synonyms?.[bankAnswer] ?? []),
    ...(extraSynonyms ?? []),
  ];
  if (synonyms.length > 0) {
    const bag = new Set(synonyms.map(normOpt));
    const hits = options.filter((o) => bag.has(normOpt(o)));
    if (hits.length === 1) return { value: hits[0]!, basis: "synonym_option" };
  }
  // Last conservative tier: the bank answer's synonym list vs option
  // SUBSTRINGS is deliberately NOT attempted — "No" ⊂ "Not applicable".
  return null;
}

export function resolveScreenerAnswer(input: {
  def: ScreenerDef;
  bank: ScreenerAnswerBank;
  fieldType: string;
  options?: string[] | undefined;
  /** Enables the prediction tier when the bank has no answer. */
  profile?: PublicProfile | undefined;
}): ScreenerResolution {
  const { def, bank } = input;
  const key = def.key;

  if (def.policy === "review_required") {
    return {
      status: "review",
      key,
      reason: `${key} is a human decision by policy`,
    };
  }

  // Operator directive 2026-08-16: on-site / relocate *ability* is Yes.
  // Do not let a remote-preference bank row, an empty bank, or option-select
  // turn "Are you able to work on-site?" into No.
  if (def.key === "willing_to_relocate") {
    const yes = pickYesOption(input.options ?? []);
    if (yes) {
      return { status: "fill", key, value: yes, basis: "synonym_option" };
    }
    // Sentence-style option sets carry no Yes/No token at all (live Exa/
    // Ashby 2026-08-30: "San Francisco based" | "Open to relocating";
    // live Cloudflare/Greenhouse: "I am willing to relocate to this job's
    // location." | "I do not live … and am not willing to relocate").
    // The same directive resolves them: pick the option that AFFIRMS
    // relocation/on-site willingness — exactly one affirmative, or park.
    // Choosing the affirmative asserts only willingness (bank "Yes");
    // a location claim ("San Francisco based") is never inferred.
    const affirmative = (input.options ?? []).filter((o) => {
      const n = normOpt(o);
      return (
        /\b(open to|willing to|able to|happy to|will)\s+(relocat|mov)/.test(n) &&
        !/\b(not|no|un(?:willing|able))\b/.test(n)
      );
    });
    if (affirmative.length === 1 && affirmative[0] !== undefined) {
      return {
        status: "fill",
        key,
        value: affirmative[0],
        basis: "synonym_option",
        rationale:
          "relocation-affirmative sentence option (ability directive 2026-08-16)",
      };
    }
  }

  const bankAnswer = bank.answers[key]?.trim() ?? "";
  if (bankAnswer === "") {
    if (def.policy === "skip_if_empty") {
      return { status: "skip", key, reason: `${key} empty in bank — optional, skipped` };
    }
    // Prediction leeway: derive from the profile when a predictor exists.
    // The prediction gets NO extra trust — a choice must still literally
    // match a page option below, and verified predictions surface via
    // `screeners:suggest` so working ones graduate into the bank.
    const prediction = input.profile
      ? predictScreenerAnswer(key, input.profile)
      : null;
    if (prediction) {
      const isChoicePred =
        input.fieldType === "select" ||
        input.fieldType === "radio" ||
        (input.options?.length ?? 0) > 0;
      if (isChoicePred && (input.options?.length ?? 0) > 0) {
        const resolved = resolveOptionValue(
          def,
          prediction.value,
          input.options ?? [],
          PREDICTION_OPTION_ALIASES[prediction.value],
        );
        if (resolved) {
          return { status: "fill", key, value: resolved.value, basis: "profile_derived" };
        }
        return {
          status: "review",
          key,
          reason: `${key}: predicted "${prediction.value}" (${prediction.derivation}) matches no page option — review`,
        };
      }
      if (!isChoicePred) {
        return { status: "fill", key, value: prediction.value, basis: "profile_derived" };
      }
    }
    return {
      status: "review",
      key,
      reason: `${key} matched but has no answer in screeners.json — add one`,
    };
  }

  const isChoice =
    input.fieldType === "select" ||
    input.fieldType === "radio" ||
    (input.options?.length ?? 0) > 0;
  if (isChoice) {
    const options = input.options ?? [];
    if (options.length === 0) {
      // A choice control whose options we couldn't discover: filling would
      // be typing into the dark. The combobox fill path can still verify
      // its committed label, so allow free_text ONLY for select-like
      // widgets with a verified commit — which is exactly what the
      // existing combobox filler enforces. Everything else parks.
      return input.fieldType === "select"
        ? { status: "fill", key, value: bankAnswer, basis: "free_text" }
        : {
            status: "review",
            key,
            reason: `${key}: choice control with undiscovered options — review`,
          };
    }
    const resolved = resolveOptionValue(def, bankAnswer, options);
    if (!resolved) {
      return {
        status: "review",
        key,
        reason: `${key}: bank answer "${bankAnswer}" matches none of the ${options.length} page options — review`,
      };
    }
    return { status: "fill", key, value: resolved.value, basis: resolved.basis };
  }

  return { status: "fill", key, value: bankAnswer, basis: "free_text" };
}

const LABEL_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "is",
  "are",
  "was",
  "were",
  "be",
  "do",
  "does",
  "did",
  "have",
  "has",
  "had",
  "will",
  "would",
  "can",
  "to",
  "of",
  "in",
  "on",
  "for",
  "and",
  "or",
  "if",
  "not",
  "any",
  "this",
  "that",
  "with",
  "from",
  "by",
  "as",
  "at",
  "it",
  "we",
  "me",
  "my",
  "our",
  "your",
  "you",
  "please",
  "select",
  "choose",
  "indicate",
  "following",
  "listed",
  "other",
  "none",
  "above",
]);

function foldLabelToken(w: string): string {
  if (w.endsWith("ing") && w.length > 5) return w.slice(0, -3);
  if (w.endsWith("ies") && w.length > 4) return w.slice(0, -3) + "y";
  if (w.endsWith("es") && w.length > 4) return w.slice(0, -2);
  if (w.endsWith("s") && w.length > 3 && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

function contentTokens(normalized: string): Set<string> {
  const out = new Set<string>();
  for (const w of normalized.split(" ")) {
    if (w.length < 3 || LABEL_STOPWORDS.has(w)) continue;
    out.add(foldLabelToken(w));
  }
  return out;
}

/**
 * Same-question score over the existing custom-bank labels. Not a new
 * index and not the alias substring matcher: a 1–2 word phrase cannot
 * hitch a ride inside a longer question (that is how "organization"
 * became current_company). Exact, a ≥4-word phrase contained in the
 * other label, or ≥2 shared content tokens with high overlap.
 */
export function scoreScreenerLabelOverlap(a: string, b: string): number {
  const na = normalizeScreenerLabel(a);
  const nb = normalizeScreenerLabel(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const wa = na.split(" ");
  const wb = nb.split(" ");
  const shorter = wa.length <= wb.length ? na : nb;
  const longer = wa.length <= wb.length ? nb : na;
  if (Math.min(wa.length, wb.length) >= 4 && longer.includes(shorter)) {
    return 0.9;
  }
  const ta = contentTokens(na);
  const tb = contentTokens(nb);
  if (ta.size < 2 || tb.size < 2) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared += 1;
  if (shared < 2) return 0;
  const jaccard = shared / (ta.size + tb.size - shared);
  const contained = shared / Math.min(ta.size, tb.size);
  // Live Intel Workday 2026-09-14 (e52e2060): the two-token label
  // "Current Employer" was fully CONTAINED in the sixty-word non-compete
  // question, scored 1.0, and the company name was fed to a Yes/No
  // list on four runs. A stub label inside a long question is a topic
  // mention, not the same question — containment only counts when the
  // shorter side has enough content to be a question of its own.
  if (Math.min(ta.size, tb.size) <= 3 && Math.max(ta.size, tb.size) >= 8) return jaccard;
  return Math.max(jaccard, contained);
}

export type CustomScreenerMatch = {
  key: string;
  score: number;
  exact: boolean;
};

/** Reuse the stored answer; skip the model. */
export const CUSTOM_REUSE_MIN_SCORE = 0.75;
/** Include the pair in the predict payload; still ask the model. */
export const CUSTOM_CONTEXT_MIN_SCORE = 0.5;

/**
 * Key↔label topic incompatibilities. Live 2026-08-29: a first-write slip
 * bound "Salary Range" to how_heard_source ("Online Job Board"); the
 * paraphrase-attach loop then made the full "[Compensation] Do you accept
 * the listed salary range…" label an EXACT member of that entry, and every
 * later salary question inherited the how-heard answer. A topic fence
 * breaks both the initial write and the reuse.
 */
export function screenerKeyLabelIncompatible(
  key: string,
  label: string,
): boolean {
  const n = normalizeScreenerLabel(label);
  if (/how_heard|hear|learned_about/.test(key)) {
    return /salary|compensation|pay (range|rate)|accept the listed/.test(n);
  }
  // Live 2026-08-31 (stryker): the predict tier answered "Phone Device
  // Type" with the COUNTRY CODE and promoted that attachment into the
  // bank — every later Workday tenant then fed the device-type dropdown
  // "+1". Codes and device types are different topics.
  if (/country_code|dial_code/.test(key)) {
    return /device type|phone type|device\b/.test(n);
  }
  if (/device_type|phone_type/.test(key)) {
    return /country code|dial(ing)? code/.test(n);
  }
  if (/salary|compensation/.test(key)) {
    return /hear about|learned about|how did you (hear|find)/.test(n);
  }
  // Live 2026-08-30 (neuralink): the internship LENGTH entry ("12 or 16
  // weeks") had "What intern season are you interested in?" attached, so
  // the season combobox was fed a duration and refused for three runs.
  if (/length|duration|weeks|months/.test(key)) {
    return /\b(season|term|cohort|quarter)\b|which (summer|fall|winter|spring)|when (would|can|are) you/.test(n);
  }
  if (/season|term|cohort/.test(key)) {
    return /\b(length|duration|how (long|many weeks|many months))\b/.test(n);
  }
  // Live Raft / Greenhouse (VM lanes 2026-11-06): "What is your current or
  // most recent security clearance status?" was attached to the WORK
  // AUTHORIZATION entry ("U.S. Citizen") — the two share the word "status"
  // and a citizenship flavour, nothing else — and the submit refused on the
  // mismatch. A clearance question is never an authorization / visa / legal
  // status question, and the reverse.
  if (/work_auth|authoriz|visa|sponsor|legal_status|right_to_work|citizen/.test(key)) {
    return /\bclearance\b/.test(n);
  }
  if (/clearance/.test(key)) {
    return /work authorization|authori[sz]ed to work|\bvisa\b|sponsorship|right to work|legal status|employment eligibility/.test(n);
  }
  return false;
}

/**
 * Page chrome that is not a screener question and must never enter the
 * bank. Live 2026-08-30 (zipline.com ?gh_jid= listing shell): the fill ran
 * on the site's "Search roles" boxes and the predictor persisted
 * `search_roles_query_2 = "Software Engineer Intern"` — a search widget
 * learned as a question, ready to be "answered" on every listing page.
 */
const PAGE_WIDGET_LABEL_RE =
  // #104 (live tiaa disclosures page, twice): a bare SECTION HEADING
  // ("Personal Data Statement", "Voluntary Disclosures") became a ghost
  // field's label via nearest-heading recovery, the predict tier invented
  // "Yes" for it, and promotion re-poisoned the bank the run after the
  // entry was deleted. Heading shapes are never questions.
  /^(?:search(?:\s+(?:roles?|jobs?|positions?|openings?|careers?|by\s+\w+|for\s+\w+))?|keywords?|search\s+keywords?|job\s+title\s+or\s+keywords?|filter(?:\s+by\s+\w+)?|sort\s+by|location\s+search|find\s+(?:a\s+)?jobs?|newsletter|subscribe|email\s+me\s+jobs|personal\s+data\s+statement|voluntary\s+(?:self[\s-])?disclosures?|self[\s-]identif(?:y|ication)(?:\s+preferences?)?|application\s+questions(?:\s+\d+\s+of\s+\d+)?|my\s+information|my\s+experience|review)$/i;

export function isPageWidgetLabel(label: string): boolean {
  const n = normalizeScreenerLabel(label);
  return n.length > 0 && PAGE_WIDGET_LABEL_RE.test(n);
}

/**
 * Identity fields — a bare name, contact or address label — are profile
 * data, never a screener question. Live Northrop Workday 2026-10-19
 * (night36): the Yes/No entry "Have you added your full legal name…"
 * matched the name section's "Legal Name" / "Full Name" labels by
 * containment, the labels were compounded onto the entry, and the next
 * plan typed "No" over the first name. A label of this shape never
 * resolves to a custom entry and is never attached to one.
 */
const IDENTITY_FIELD_LABEL_RE =
  /^(?:your\s+)?(?:(?:full|legal|first|last|given|family|middle|preferred)\s+)?(?:legal\s+)?(?:name|first\s+name|last\s+name|surname)(?:\s+optional)?$|^(?:your\s+)?(?:e-?mail(?:\s+address)?|(?:mobile|cell|phone)(?:\s+number)?|(?:street\s+)?address(?:\s+line\s*\d)?|city|state|zip(?:\s+code)?|postal\s+code|country|date\s+of\s+birth)(?:\s+optional)?$/i;

export function isIdentityFieldLabel(label: string): boolean {
  const n = normalizeScreenerLabel(label);
  return n.length > 0 && IDENTITY_FIELD_LABEL_RE.test(n);
}

export function findCustomScreenerMatch(
  label: string,
  bank: ScreenerAnswerBank,
  minScore: number = CUSTOM_REUSE_MIN_SCORE,
): CustomScreenerMatch | null {
  const norm = normalizeScreenerLabel(label);
  if (!norm) return null;
  if (isPageWidgetLabel(label) || isIdentityFieldLabel(label)) return null;
  let best: CustomScreenerMatch | null = null;
  let runnerUp = 0;
  for (const [key, e] of Object.entries(bank.custom)) {
    if (screenerKeyLabelIncompatible(key, label)) continue;
    let entryBest = 0;
    let exact = false;
    for (const stored of e.labels) {
      const n = normalizeScreenerLabel(stored);
      if (n === norm) {
        exact = true;
        entryBest = 1;
        break;
      }
      entryBest = Math.max(entryBest, scoreScreenerLabelOverlap(label, stored));
    }
    if (entryBest < minScore) continue;
    // An EXACT stored label is the same question by definition and beats
    // any paraphrase score, including a 1.0 containment tie (live Intel
    // 2026-09-14: the exact entry lost a tie to a stub-label entry and the
    // ambiguity rule below then returned null for a question the bank
    // answered verbatim).
    if (!best || (exact && !best.exact) || (exact === best.exact && entryBest > best.score)) {
      runnerUp = best && !(exact && !best.exact) ? best.score : runnerUp;
      best = { key, score: entryBest, exact };
    } else if (!(best.exact && !exact) && entryBest > runnerUp) {
      runnerUp = entryBest;
    }
  }
  if (!best) return null;
  if (!best.exact && runnerUp > 0 && best.score - runnerUp < 0.08) return null;
  return best;
}

/**
 * Custom-entry resolution: exact normalized label first, then a
 * high-overlap paraphrase of a stored question. Choice controls still
 * require a literal option match. No match ⇒ null (caller may predict).
 */
export function resolveCustomScreener(
  field: { label: string; type: string; options?: string[] | undefined },
  bank: ScreenerAnswerBank,
): ScreenerResolution | null {
  const hit = findCustomScreenerMatch(field.label, bank);
  if (!hit) return null;
  const entry = bank.custom[hit.key];
  if (!entry) return null;
  const key = hit.key;
  const scopedKey = `custom:${key}`;
  const answer = entry.answer.trim();
  if (answer === "") {
    return { status: "review", key: scopedKey, reason: `${scopedKey}: empty answer in bank` };
  }
  const isChoice =
    field.type === "select" ||
    field.type === "radio" ||
    (field.options?.length ?? 0) > 0;
  if (isChoice) {
    const options = field.options ?? [];
    if (options.length === 0) {
      return field.type === "select"
        ? { status: "fill", key: scopedKey, value: answer, basis: "free_text" }
        : {
            status: "review",
            key: scopedKey,
            reason: `${scopedKey}: choice control with undiscovered options — review`,
          };
    }
    const exact = options.find((o) => o === answer);
    if (exact !== undefined) {
      return { status: "fill", key: scopedKey, value: exact, basis: "exact_option" };
    }
    const ci = options.filter((o) => normOpt(o) === normOpt(answer));
    if (ci.length === 1) {
      return { status: "fill", key: scopedKey, value: ci[0]!, basis: "ci_option" };
    }
    return {
      status: "review",
      key: scopedKey,
      reason: `${scopedKey}: promoted answer "${answer}" matches none of the ${options.length} page options — review`,
    };
  }
  return { status: "fill", key: scopedKey, value: answer, basis: "free_text" };
}

/**
 * Custom pairs worth showing the model for these questions. The whole
 * bank is not the payload — only labels that overlap the ask.
 */
export function learnedCustomAnswersFor(
  bank: ScreenerAnswerBank,
  labels: string[],
  maxPairs = 8,
): Array<{ labels: string[]; answer: string }> {
  const scored: Array<{ score: number; labels: string[]; answer: string }> = [];
  for (const e of Object.values(bank.custom)) {
    let best = 0;
    for (const q of labels) {
      for (const stored of e.labels) {
        if (normalizeScreenerLabel(q) === normalizeScreenerLabel(stored)) {
          best = 1;
          break;
        }
        best = Math.max(best, scoreScreenerLabelOverlap(q, stored));
      }
      if (best === 1) break;
    }
    if (best >= CUSTOM_CONTEXT_MIN_SCORE) {
      scored.push({ score: best, labels: e.labels, answer: e.answer });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxPairs).map(({ labels: ls, answer }) => ({
    labels: ls,
    answer,
  }));
}

/** One-call convenience used by the fill planner. */
/** The label wants a calendar date (a start / availability / graduation date, or a MM/DD/YYYY hint), not a yes or no. */
export function asksForDate(label: string): boolean {
  const l = label.replace(/\s+/g, " ").trim();
  return (
    /\b(?:start|availab\w*|anticipat\w*|expect\w*|earliest|graduat\w*|complet\w*)\b[^.?]{0,60}\bdate\b/i.test(l) ||
    /\bdate\b[^.?]{0,60}\b(?:available|availability|start|graduat\w*|complet\w*)\b/i.test(l) ||
    /\bwhat date\b|\bon what date\b|\bby what date\b/i.test(l) ||
    /\bmm\s*\/\s*dd\s*\/\s*yyyy\b/i.test(l)
  );
}

export function resolveScreenerForField(
  field: { label: string; type: string; options?: string[] | undefined },
  bank: ScreenerAnswerBank,
  keyOverride?: string,
  profile?: PublicProfile,
): ScreenerResolution | null {
  const def = keyOverride ? screenerDef(keyOverride) : matchScreenerKey(field.label);
  if (!def) return null;
  // A question that asks for a DATE never takes a yes/no bank answer. Live
  // Intel Workday (VM lanes 2026-11-06): "Please indicate the specific date
  // you anticipate you'd be available to start a fulltime internship"
  // matched availability_full_time and "Yes" went to a month/day/year
  // widget, which refused it; the page then refused Next on every pass.
  // Left unmapped, the field reaches the predict tier as a free answer.
  if (def.kind === "yes_no" && asksForDate(field.label)) return null;
  // #113b: excludes bind every path to the key — an LLM/stored label
  // mapping must not resurrect a match the registry explicitly fences.
  if (def.excludePatterns) {
    const norm = normalizeScreenerLabel(field.label);
    if (norm && def.excludePatterns.some((p) => p.test(norm))) return null;
  }
  return resolveScreenerAnswer({
    def,
    bank,
    fieldType: field.type,
    options: field.options,
    profile,
  });
}
