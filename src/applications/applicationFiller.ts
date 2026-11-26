import fs from "node:fs";
import path from "node:path";
import { getConfig } from "../config/index.js";
import { writeJsonAtomic } from "../storage/atomicJson.js";
import { recordFillRun } from "../storage/fillOutcomes.js";
import { loadAnswerAliases } from "../candidate/answerAliases.js";
import { loadPublicProfile } from "../candidate/publicProfileIO.js";
import { educationForApplication, educationProfile, educationBank, educationInstruction } from "../candidate/applicationEducation.js";
import {
  getProfileValue,
  type PublicProfile,
} from "../candidate/publicProfile.js";
import { GreenhouseAdapterV1 } from "../ats/greenhouse/v1.js";
import { LeverAdapterV1, leverFullNameMatcher } from "../ats/lever/v1.js";
import { AshbyAdapterV1, ashbyFullNameMatcher } from "../ats/ashby/v1.js";
import { WorkableAdapterV1 } from "../ats/workable/v1.js";
import { GenericAdapterV1, genericFullNameMatcher } from "../ats/generic/v1.js";
import {
  heldAnswerFromReason,
  isOptionMismatchReview,
  selectScreenerOptions,
  type OptionSelectItem,
} from "./screenerOptionSelect.js";
import {
  essayAutofillAvailable,
  extractPostingContext,
  generateEssayAnswers,
  mergePostingContext,
} from "./essayAutofill.js";
import {
  isYesNoDisclosureQuestion, essayFieldsOnly } from "./essayDetector.js";
import { postSandboxTrace } from "../sandbox/trace.js";
import { logger } from "../logging/logger.js";
import type { EmailLlmClient } from "../contacts/emailLlm.js";
import { WorkdayAdapterV1 } from "../ats/workday/v1.js";
import {
  annotateFullNameField,
  type FullNameFieldMatcher,
} from "../ats/shared/nameComposition.js";
import { detectAts } from "../ats/registry.js";
import {
  applyHarvestedOptions,
  findOtherOption,
  type AnswerSpace,
} from "../ats/shared/optionHarvest.js";
import {
  mapDiscoveredFields,
  type MappedField,
} from "./fieldNormalization.js";
import { buildFillPlan } from "./resolveAnswers.js";
import { toApprovedFillPlan } from "./approvedFillPlan.js";
import { assertFormFillAllowed } from "./formFillGuards.js";
import {
  loadAtsFixture,
  type AtsFixtureName,
} from "./atsFixtureInspect.js";
import { withFixtureHtmlPage } from "../browser/fixtureSession.js";
import { redactFillReportForArtifact } from "./fillReportRedaction.js";
import type { Db } from "../storage/db/client.js";
import type {
  ApplicationAdapter,
  DiscoveredField,
  FillResult,
  FormResetResult,
  FormVerificationResult,
  ResolvedApplicationAnswers,
  UploadVerification,
} from "../ats/adapter.js";
import type { Page } from "playwright";
import type { FillPlanEntry } from "./resolveAnswers.js";
import {
  attachCustomScreenerLabel,
  rememberPredictedScreenerAnswer,
  tryLoadScreenerBank,
} from "../candidate/screenersIO.js";
import {
  isIdentityFieldLabel,
  matchScreenerKey,
  findCustomScreenerMatch,
  normalizeScreenerLabel,
  resolveCustomScreener,
  resolveScreenerForField,
  screenerKeyFitsField,
  type ScreenerResolution,
} from "../candidate/screenerMatch.js";
import { mapScreenerLabels } from "./screenerLlmMap.js";
import {
  isCaptureWorthyQuestion,
  predictAnswersForQuestions,
  recordUnmappedScreenerQuestions,
} from "./screenerPredictionLlm.js";
import { isApplicationConsentField } from "./consentFields.js";
import { isDemographicsField as screenerIsDemographic } from "./essayDetector.js";
import { isSensitiveCanonical } from "./sensitiveCanonicals.js";
import type { ApprovedFillPlan } from "./approvedFillPlan.js";
import type { FieldMeta } from "../ats/greenhouse/fill.js";
import { buildHumanEssayEntries } from "./essayFill.js";
import { greenhouseFillEssays } from "../ats/greenhouse/essayFill.js";
import { pickOptionLabel } from "../ats/greenhouse/comboboxFill.js";

/**
 * Fill-capable adapters. The base ApplicationAdapter interface leaves
 * fill methods optional because the leftover unsupported adapter has
 * none — fill never uses that adapter; unmatched pages use generic.
 */
export type FillCapableAdapter = ApplicationAdapter & {
  setFillContext(entries: FillPlanEntry[], fields: DiscoveredField[]): void;
  setApprovedFillPlan(plan: ApprovedFillPlan, profile?: PublicProfile): void;
  fill(page: Page, answers: ResolvedApplicationAnswers): Promise<FillResult>;
  verify(
    page: Page,
    expected: ResolvedApplicationAnswers,
  ): Promise<FormVerificationResult>;
  uploadResume(page: Page, resumePath: string): Promise<UploadVerification>;
  resetForm(page: Page): Promise<FormResetResult>;
  uploadCoverLetter?(
    page: Page,
    coverLetterPath: string,
  ): Promise<UploadVerification>;
};

/**
 * #268: registry keys whose `review_required` policy is overridden by the
 * operator — the predict tier answers them (options verbatim / validated).
 */
export const LLM_DECIDED_REVIEW_KEYS: ReadonlySet<string> = new Set([
  "salary_expectations",
  "notice_period",
]);

/** Fresh instance per run — the registry's singletons must not carry plan state. */
const FILLABLE_ADAPTERS: Record<string, () => FillCapableAdapter> = {
  greenhouse: () => new GreenhouseAdapterV1(),
  lever: () => new LeverAdapterV1(),
  ashby: () => new AshbyAdapterV1(),
  workable: () => new WorkableAdapterV1(),
  workday: () => new WorkdayAdapterV1(),
  // The long tail: any company-hosted form. Last resort by construction —
  // detectAtsFromUrl only reports "generic" after every vendor declines.
  generic: () => new GenericAdapterV1(),
};

/** Single full-name fields need annotation before planning (see nameComposition). */
const FULL_NAME_MATCHERS: Record<string, FullNameFieldMatcher> = {
  lever: leverFullNameMatcher,
  ashby: ashbyFullNameMatcher,
  generic: genericFullNameMatcher,
};

/**
 * Alias/profile mapping is greedy: "organization" inside a Yes/No
 * question becomes current_company. If the control's own list cannot
 * hold that value and has no Other, the mapping is wrong — drop it so
 * predict answers the question that is actually on the page.
 */
/** A two-or-three option list that is Yes/No (with an optional decline) — a question, never a company or school name. */
function isYesNoOptions(options: readonly string[]): boolean {
  const norm = options.map((o) => o.trim().toLowerCase());
  const core = norm.filter((o) => !/prefer not|decline|n\/a|not applicable/.test(o));
  return core.length === 2 && core.includes("yes") && core.includes("no");
}

export function releaseUnplaceableProfileMappings(
  mapped: MappedField[],
  profile: PublicProfile,
): void {
  for (const f of mapped) {
    if (!f.canonical_field) continue;
    // A sensitive canonical is answered from the sensitive profile, never
    // the public one — releasing it here (live Point72, VM lanes
    // 2026-11-06) handed a veteran question to the predict tier, which
    // rightly refuses self-ID, and the submit was withheld.
    if (isSensitiveCanonical(f.canonical_field)) continue;
    if (screenerIsDemographic(f)) continue;
    const options = (f.options ?? []).filter(
      (o) => o.trim() !== "" && !/^select\b/i.test(o.trim()),
    );
    // Live Gem (VM lanes 2026-11-06): a citizenship radio GROUP was discovered
    // as its members — "Non-citizen allowed to work for CURRENT employer
    // only" alias-mapped to current_company, "Non-citizen seeking work
    // authorization" to work_authorization — and the fill tried to pick
    // "Summer Atlantic Capital" / "Yes" among radios that have no such
    // option. A lone radio or checkbox member carries no option list; a
    // profile TEXT fact can only land on it when the member's own label is
    // that value. Otherwise the mapping is released and the group's
    // question is answered by the screener tiers.
    if (options.length === 0 && (f.type === "radio" || f.type === "checkbox")) {
      const raw = getProfileValue(profile, f.canonical_field);
      const label = (f.label ?? "").trim().toLowerCase();
      const value = raw === undefined || raw === null ? "" : String(raw).trim().toLowerCase();
      if (value !== "" && label !== "" && (label === value || label.includes(value) || value.includes(label))) continue;
      if (value === "") continue;
      // A yes/no-valued fact on a lone CHECKBOX ("I am authorized to work…")
      // is the long-standing checkbox path — untouched here; a radio member
      // takes a yes/no only when its own label is the Yes or the No.
      if (/^(?:yes|no|true|false)$/i.test(value) && (f.type === "checkbox" || /^(?:yes|no)\b/i.test(label))) continue;
      f.canonical_field = null;
      f.mapping_confidence = "none";
      continue;
    }
    // Live Amgen wd1 2026-11-12 (app 4c0f77db): "Are you currently enrolled
    // in a program within a scientific field of study…?" — a Yes/No listbox
    // already holding "No" — alias-mapped to `major` by its "field of
    // study" phrase, the plan wanted the profile's major on it and the
    // page parked on "holds a different value than planned". A select
    // whose current answer is a Yes/No is a yes/no question: a TEXT
    // profile fact can never be its answer, with or without a harvested
    // option list.
    const current = String(f.currentValue ?? "").trim();
    if (f.type === "select" && /^(?:yes|no)$/i.test(current)) {
      const raw = getProfileValue(profile, f.canonical_field);
      if (!/^(?:yes|no|true|false)$/i.test(String(raw ?? "").trim())) {
        f.canonical_field = null;
        f.mapping_confidence = "none";
        continue;
      }
    }
    if (options.length < 2) continue;
    const raw = getProfileValue(profile, f.canonical_field);
    // An option control mapped to a profile canonical the profile does
    // not hold (live Intel Workday 2026-09-14: a Yes/No "secondary
    // non-Intel employment?" read as current_company, profile blank) can
    // never be filled from the profile — release it so the screener path
    // answers the question that is on the page, and the submit-stage
    // evidence check has no phantom expectation to fail against.
    if (raw === undefined || raw === null || raw === "") {
      if (!isYesNoOptions(options)) continue;
      f.canonical_field = null;
      f.mapping_confidence = "none";
      continue;
    }
    if (pickOptionLabel(options, String(raw)).ok) continue;
    if (findOtherOption(f.options ?? [])) continue;
    f.canonical_field = null;
    f.mapping_confidence = "none";
  }
}

/**
 * Fixtures runAtsFixtureFill will execute against ("essay" is a
 * greenhouse-form fixture used by the human-essay path). The CLI imports
 * this — one list, no drift.
 */
export const FILLABLE_FIXTURE_NAMES: readonly string[] = [
  "greenhouse",
  "essay",
  "lever",
  "ashby",
];

export type ApplicationFillReport = {
  mode: "plan_only" | "executed";
  ats: string;
  url: string;
  plan: ReturnType<typeof buildFillPlan>;
  approved_plan?: ReturnType<typeof toApprovedFillPlan>;
  fill?: FillResult;
  /** Human-authored essay answers only; absent when none were provided. */
  essay_fill?: FillResult;
  verify?: FormVerificationResult;
  uploads?: UploadVerification[];
  reset?: FormResetResult;
  submit_attempted: false;
  notes: string[];
  report_path?: string;
  operator_brief?: import("./operatorFieldBrief.js").OperatorFieldBrief;
};

/**
 * A closed field answered with the form's own "Other" option because the
 * candidate's real answer was not among the choices. `intended` is that
 * real answer — it belongs in the free-text box such forms reveal once
 * "Other" is chosen (see fillOtherSpecify).
 */
export type OtherFallback = {
  field_id: string;
  label: string;
  chose: string;
  intended: string | null;
};

export async function planApplicationFill(input: {
  url: string;
  html: string;
  profile?: PublicProfile;
  /**
   * When set, questions nothing could answer are captured into the
   * prediction queue AND surfaced as "Answer needed" review items carrying
   * this application (so the console shows company/role next to the
   * question). Absent (fixture/plan-only paths), nothing is written.
   */
  capture?: { db: Db; applicationId: string | null };
  /**
   * Options scraped from the LIVE controls (see optionHarvest.ts). The
   * HTML alone cannot see a React-select's list, so without this every
   * dropdown reaches the planner with an empty answer space and every
   * downstream tier degrades to blind free-text. Absent on fixture and
   * plan-only paths, which have no live page to open.
   */
  liveOptions?: Map<string, string[]>;
  /**
   * field id → CLOSED (choose from the list only) vs OPEN (type anything).
   * Recorded by the same live probe. A closed field whose answer is not on
   * the list takes the form's own "Other" escape hatch instead of typing a
   * string the control will reject.
   */
  answerSpace?: Map<string, AnswerSpace>;
  /**
   * Test seam (predictive gauntlet): injected LLM client for the
   * option-select and predict tiers. Production always builds its own from
   * the configured key; both tiers stay behind their flags either way.
   */
  llmClient?: EmailLlmClient;
  /**
   * Employer/role text harvested from pages the flow ALREADY walked
   * (posting page, iframe outer shell) — see extractPostingContext. The
   * form page itself is extracted here and merged in, so callers only
   * need to pass what this function cannot see. Grounds "why us" essays;
   * without it "Why <company>?" is unanswerable by construction (live
   * artifacts 1787010568814/1787010626392 shipped a BLANK essay).
   */
  postingContext?: string;
}): Promise<{
  adapter: FillCapableAdapter;
  plan: ReturnType<typeof buildFillPlan>;
  approvedPlan: ReturnType<typeof toApprovedFillPlan>;
  fields: DiscoveredField[];
  /** Closed fields answered "Other" — and the answer that belongs in the
   * text box the form reveals next. Consumed by the other-specify sweep. */
  otherFallbacks: OtherFallback[];
}> {
  const { adapter: detected } = await detectAts({
    url: input.url,
    html: input.html,
  });
  // Vendor adapters win on their own hosts. Everything else — including
  // a page HTML detection used to call "unsupported" — uses generic.
  // Live 2026-08-19: Paylocity Apply had no `<form>` wrapper, detectAts
  // returned unsupported, and this throw killed a form that was already
  // on screen. Mutation stays behind the fill flags.
  const makeAdapter =
    FILLABLE_ADAPTERS[detected.id] ?? (() => new GenericAdapterV1());
  const adapter = makeAdapter();
  const discovered = await adapter.discoverFields({ html: input.html });
  // Give every tier below the real answer space before it decides anything.
  const fields = input.liveOptions
    ? applyHarvestedOptions(discovered, input.liveOptions)
    : discovered;
  const aliases = loadAnswerAliases();
  const nameMatcher = FULL_NAME_MATCHERS[adapter.id];
  const mapped = nameMatcher
    ? annotateFullNameField(mapDiscoveredFields(fields, aliases), nameMatcher)
    : mapDiscoveredFields(fields, aliases);
  const education = input.capture?.applicationId ? educationForApplication(input.capture.db, input.capture.applicationId) : null;
  const approvedEducation = educationInstruction(education);
  const profile = educationProfile(input.profile ?? loadPublicProfile(), education);
  // A Yes/No (or any closed list) that aliases mapped to a profile fact
  // whose value is not on the list is not a profile field. Drop the
  // mapping so predict can answer the question that is actually there.
  releaseUnplaceableProfileMappings(mapped, profile);

  // Screener pass for otherwise-unmapped fields: deterministic patterns
  // first; the flag-gated LLM assist maps only the leftovers (labels +
  // options + registry descriptions — never answers). Every mapping still
  // resolves through the deterministic option-verified bank path.
  // Consent / major-option checkboxes / inspector placeholders are not
  // questions — they must not drown the Answer-needed queue.
  const screenerResolutions = new Map<string, ScreenerResolution>();
  const bank = educationBank(tryLoadScreenerBank(), education);
  const candidates = mapped.filter(
    (f) =>
      !f.canonical_field &&
      // Night36: a Yes/No disclosure rendered as a textarea ("… If yes,
      // explain. If no, type N/A.") is a screener — registry, bank and
      // predict tiers all apply. Real essay prompts keep the essay path.
      (f.type !== "textarea" || isYesNoDisclosureQuestion(f.label)) &&
      f.type !== "file" &&
      // Night36 (Northrop Workday): a bare name/contact label is profile
      // data — never a screener candidate for any tier.
      !isIdentityFieldLabel(f.label) &&
      !screenerIsDemographic(f) &&
      !isApplicationConsentField(f) &&
      isCaptureWorthyQuestion(f),
  );
  // #100 (live tiaa page 7): Workday renders NUMBER boxes as textareas —
  // "What is your GPA in your major?" lives in the operator's bank but
  // the candidates filter excluded textareas entirely. Deterministic bank
  // passes only (exact/high-overlap stored labels); the LLM map and
  // predict tiers never see textareas, so real essay prompts keep the
  // essay path.
  const textareaCandidates = bank
    ? mapped.filter(
        (f) =>
          !f.canonical_field &&
          f.type === "textarea" &&
          !isIdentityFieldLabel(f.label) &&
          !screenerIsDemographic(f) &&
          !isApplicationConsentField(f) &&
          isCaptureWorthyQuestion(f),
      )
    : [];
  for (const f of textareaCandidates) {
    const custom = resolveCustomScreener(
      { label: f.label, type: f.type, options: f.options },
      bank!,
    );
    if (custom && custom.status === "fill" && String(custom.value).length <= 80) {
      screenerResolutions.set(f.id, custom);
    }
  }
  if (bank) {
    const unmatchedForLlm: typeof candidates = [];
    for (const f of candidates) {
      // #100b: an EXACT stored custom label is the strongest signal on the
      // page — it beats a core screener-key phrase match. Live: "Please
      // indicate the highest level of education you have completed."
      // phrase-matched core `education_level` ("Undergrad", no such
      // option) while the custom entry stored this exact question.
      const exactCustom = findCustomScreenerMatch(f.label, bank);
      if (exactCustom?.exact) {
        const custom = resolveCustomScreener(
          { label: f.label, type: f.type, options: f.options },
          bank,
        );
        if (custom) {
          screenerResolutions.set(f.id, custom);
          continue;
        }
      }
      if (matchScreenerKey(f.label)) {
        const r = resolveScreenerForField(
          { label: f.label, type: f.type, options: f.options },
          bank,
          undefined,
          profile,
        );
        if (r) {
          screenerResolutions.set(f.id, r);
          continue;
        }
        // The key matched but the registry fences it for THIS label (an
        // exclude pattern, or a date question behind a yes/no key — live
        // Intel 2026-11-06): the question is still open, so it goes on to
        // the custom bank and the model tiers instead of silently skipping.
      }
      // Custom bank: exact or high-overlap question label. A hit
      // compounds the new wording onto the entry so the next form is exact.
      const custom = resolveCustomScreener(
        { label: f.label, type: f.type, options: f.options },
        bank,
      );
      if (custom) {
        screenerResolutions.set(f.id, custom);
        const rawKey = custom.key.startsWith("custom:")
          ? custom.key.slice("custom:".length)
          : custom.key;
        try {
          attachCustomScreenerLabel(rawKey, f.label);
        } catch {
          // compounding the label is best-effort
        }
        continue;
      }
      unmatchedForLlm.push(f);
    }
    if (unmatchedForLlm.length > 0) {
      const mappings = await mapScreenerLabels({
        ats: adapter.id,
        labels: unmatchedForLlm.map((f) => ({
          label: f.label,
          options: f.options,
        })),
      });
      const byLabel = new Map(mappings.map((m) => [m.label, m.key]));
      for (const f of unmatchedForLlm) {
        const key = byLabel.get(f.label);
        if (!key || !screenerKeyFitsField(key, f)) continue;
        const r = resolveScreenerForField(
          { label: f.label, type: f.type, options: f.options },
          bank,
          key,
          profile,
        );
        if (r) screenerResolutions.set(f.id, r);
      }
    }
  }

  const otherFallbacks: OtherFallback[] = [];
  // #268 (operator directive 2026-09-11, salary: "use the llm predictor to
  // decide and eventually once you find a solid value then choose"): keys the
  // registry holds as review_required by policy go to the predict tier
  // instead of parking the application. Notice period rides along — for a
  // student it is "available immediately", not a negotiation.
  for (const [id, r] of screenerResolutions) {
    if (r.status === "review" && LLM_DECIDED_REVIEW_KEYS.has(r.key)) {
      screenerResolutions.delete(id);
    }
  }
  const unanswered = candidates.filter((f) => !screenerResolutions.has(f.id));
  if (unanswered.length > 0) {
    try {
      const predicted = await predictAnswersForQuestions(
        unanswered.map((f) => ({
          id: f.id,
          label: f.label,
          options: f.options,
          control: f.type,
        })),
        input.llmClient,
        input.url,
        approvedEducation,
      );
      for (const [id, p] of predicted) {
        screenerResolutions.set(id, {
          status: "fill",
          key: `custom:predicted:${id}`,
          value: p.value,
          basis: p.intended ? "other_option" : "llm_predict",
          rationale: p.basis,
        });
        // The model's real answer was not on the list, so it chose the
        // form's "Other". Remember what it actually meant — that goes in
        // the specify box the form reveals next.
        if (p.intended) {
          const field = unanswered.find((f) => f.id === id);
          otherFallbacks.push({
            field_id: id,
            label: field?.label ?? id,
            chose: p.value,
            intended: p.intended,
          });
        }
      }
    } catch {
      // plan-time predict is best-effort; a model error must never break a plan
    }
  }

  const unmappedReasons = new Map<string, string>();
  if (getConfig().screenerPredictLlmEnabled) {
    for (const f of unanswered) {
      if (!screenerResolutions.has(f.id)) {
        unmappedReasons.set(f.id, "Predict produced no usable answer");
      }
    }
  }

  const stillUnmapped = candidates.filter((f) => !screenerResolutions.has(f.id));
  // Capture even with no screener bank on disk — otherwise unanswered
  // questions vanish. Fixture/plan-only paths omit `capture`.
  if (stillUnmapped.length > 0 && input.capture) {
    try {
      recordUnmappedScreenerQuestions({
        db: input.capture.db,
        applicationId: input.capture.applicationId,
        ats: adapter.id,
        questions: stillUnmapped.map((f) => ({
          label: f.label,
          type: f.type,
          options: f.options,
        })),
      });
    } catch {
      // capture is best-effort; a queue error must never break a plan
    }
  }

  // Last screener tier: an answer we HOLD that the literal matcher could
  // not place on the page's option list. One batched call; the model may
  // only choose from the page's own options and its choice is validated
  // verbatim, so it cannot invent one. Abstention parks exactly as before.
  if (screenerResolutions.size > 0) {
    const mismatched: OptionSelectItem[] = [];
    for (const [fieldId, resolution] of screenerResolutions) {
      if (!isOptionMismatchReview(resolution)) continue;
      const field = mapped.find((f) => f.id === fieldId);
      const answer = heldAnswerFromReason(resolution.reason);
      if (!field || !answer || (field.options?.length ?? 0) === 0) continue;
      mismatched.push({
        key: fieldId,
        question: field.label,
        answer,
        options: field.options ?? [],
      });
    }
    if (mismatched.length > 0) {
      const chosen = await selectScreenerOptions({
        items: mismatched,
        ...(input.llmClient ? { client: input.llmClient } : {}),
        traceUrl: input.url,
      });
      for (const c of chosen) {
        const prior = screenerResolutions.get(c.key);
        screenerResolutions.set(c.key, {
          status: "fill",
          key: prior && "key" in prior ? prior.key : c.key,
          value: c.option,
          basis: "llm_option",
        });
        // #121 (live databricks 2026-09-01): the submit stage's one-shot
        // refill re-plans the page, and the option-select model is not
        // deterministic — the fill chose "Later than Summer 2028" for the
        // graduation-date bucket list while the refill carried the raw
        // bank answer ("May 2029") and could match nothing. Remember the
        // validated pick (first-write-wins, topic-fenced) so the SAME
        // question resolves to the same option on every later plan.
        const field = mapped.find((f) => f.id === c.key);
        if (field) {
          try {
            // Bank custom keys are BARE snake_case (parse enforces on
            // load, not write — a bad key here poisoned the whole bank
            // on 2026-09-01 and crashed every later plan).
            const key = `opt_${normalizeScreenerLabel(field.label)
              .replace(/[^a-z0-9]+/g, "_")
              .replace(/^_+|_+$/g, "")}`.slice(0, 60);
            if (/^[a-z0-9_]{2,60}$/.test(key)) {
              rememberPredictedScreenerAnswer({
                key,
                answer: c.option,
                label: field.label,
              });
            }
          } catch {
            // bank persist is best-effort; a write error must not drop a fill
          }
        }
      }
    }
  }

  // #111 (live stripe 0a2dbfa6): "First location preference" held
  // closest_location's country-grained bank answer; against an OFFICE
  // list the literal matcher and the option-select model both rightly
  // refused — "United States" cannot disambiguate three US offices. A
  // mismatch still parked after option-select is released to the predict
  // tier, which carries the operator context (city) and must still answer
  // VERBATIM from the page's own options (validatePrediction). Abstention
  // keeps the review park. Demographics never take this path.
  {
    const releasable = [...screenerResolutions.entries()]
      .filter(([, r]) => isOptionMismatchReview(r))
      .map(([id]) => mapped.find((f) => f.id === id))
      .filter(
        (f): f is NonNullable<typeof f> =>
          !!f && (f.options?.length ?? 0) > 0 && !screenerIsDemographic(f),
      );
    if (releasable.length > 0) {
      try {
        const predicted = await predictAnswersForQuestions(
          releasable.map((f) => ({
            id: f.id,
            label: f.label,
            options: f.options,
            control: f.type,
          })),
          input.llmClient,
          input.url,
          approvedEducation,
        );
        for (const [id, p] of predicted) {
          screenerResolutions.set(id, {
            status: "fill",
            key: `custom:predicted:${id}`,
            value: p.value,
            basis: p.intended ? "other_option" : "llm_predict",
            rationale: p.basis,
          });
          if (p.intended) {
            const field = releasable.find((f) => f.id === id);
            otherFallbacks.push({
              field_id: id,
              label: field?.label ?? id,
              chose: p.value,
              intended: p.intended,
            });
          }
        }
      } catch {
        // best-effort: a model error keeps the review park exactly as before
      }
    }
  }

  // "Other" escape hatch (operator directive 2026-08-14). A CLOSED field
  // whose answer space we scraped, whose true answer is genuinely not on
  // the list, and which offers "Other" — that is the form telling us what
  // to do when our answer is not listed. Choosing it is following the
  // form's own instruction, not guessing, so it fills; the true answer is
  // carried forward for the free-text box the form reveals next (Appian:
  // the university-organizations dropdown listed no real organization,
  // only "Other", and the run instead typed a name the list rejected).
  //
  // Deliberately last: every tier that could produce a REAL option answer
  // has already run. This only rescues fields that would otherwise park.
  for (const [fieldId, resolution] of screenerResolutions) {
    if (!isOptionMismatchReview(resolution)) continue;
    if (input.answerSpace && input.answerSpace.get(fieldId) !== "closed") continue;
    const field = mapped.find((f) => f.id === fieldId);
    const options = field?.options ?? [];
    if (!field || options.length === 0) continue;
    const other = findOtherOption(options);
    if (!other) continue;
    const intended = heldAnswerFromReason(resolution.reason);
    screenerResolutions.set(fieldId, {
      status: "fill",
      key: resolution.key,
      value: other,
      basis: "other_option",
    });
    otherFallbacks.push({
      field_id: fieldId,
      label: field.label,
      chose: other,
      intended: intended ?? null,
    });
  }
  if (otherFallbacks.length > 0) {
    logger.info("closed fields answered via the form's own Other option", {
      service: "screeners",
      action: "other_fallback",
      metadata: {
        count: otherFallbacks.length,
        labels: otherFallbacks.map((o) => o.label.slice(0, 60)),
      },
    });
  }

  // Essays fill from about-me.md when the LLM path is already on
  // (ESSAY_AUTOFILL_ENABLED or SCREENER_PREDICT_LLM_ENABLED). Off / no
  // context / rejected draft ⇒ skip with the real reason, not a policy lie.
  const essayAnswers = new Map<string, string>();
  const essayNotes: string[] = [];
  const essayIds = new Set(
    essayFieldsOnly(mapped)
      .filter((e) => e.is_essay)
      .map((e) => e.field_id),
  );
  const essayFields = mapped.filter(
    (f) =>
      (essayIds.has(f.id) || f.type === "textarea") &&
      (f.label ?? "").trim().length > 0,
  );
  const essayAvail = essayAutofillAvailable();
  if (essayFields.length > 0 && !essayAvail.ok) {
    essayNotes.push(`essay autofill skipped: ${essayAvail.reason}`);
    await postSandboxTrace(input.url, {
      kind: "essay skip",
      lines: [`essay autofill skipped: ${essayAvail.reason}`],
    });
  }
  if (essayFields.length > 0 && essayAvail.ok) {
    const generated = await generateEssayAnswers({
      items: essayFields.map((f) => ({ fieldId: f.id, question: f.label })),
      postingContext: mergePostingContext(
        input.postingContext,
        extractPostingContext(input.html),
      ),
      ...(input.llmClient ? { client: input.llmClient } : {}),
      traceUrl: input.url,
      ...(approvedEducation ? { approvedContext: approvedEducation } : {}),
    });
    essayNotes.push(...generated.notes);
    for (const a of generated.answers) essayAnswers.set(a.fieldId, a.answer);
  }
  for (const note of essayNotes) {
    logger.info("essay autofill note", {
      service: "essays",
      action: "autofill_note",
      metadata: { note },
    });
  }

  const plan = buildFillPlan(mapped, profile, {
    screenerResolutions,
    ...(essayAnswers.size > 0 ? { essayAnswers } : {}),
    ...(essayFields.length > 0 && essayAnswers.size === 0
      ? {
          essaySkipReason:
            essayNotes[0] ?? "Essay generation produced no answer",
        }
      : {}),
    ...(unmappedReasons.size > 0 ? { unmappedReasons } : {}),
  });

  // Off-list PROFILE values on closed fields take the form's "Other" too.
  // The screener pass above only covers screener-resolved fields; a field
  // the ALIASES mapped (school, city…) is filled from the profile inside
  // buildFillPlan — and when that value is not on the control's list, the
  // fill-time option matcher refuses and the field stays empty. Live
  // (neuralink, run 2a9f9930): the relocation combobox got the profile's
  // "Baltimore, Maryland…" — "no option matches", blank field. The check
  // here uses the SAME matcher fill-time uses (pickOptionLabel, with all
  // its degree/location/yes-no synonym tiers), so a value that fill-time
  // WOULD place is left alone; only a value that is provably going to fail
  // is diverted to the form's own escape hatch. Demographics never divert
  // — a wrong guess there puts words in the candidate's mouth.
  for (const entry of plan.entries) {
    // Plan-level actions are lowercase ("fill"); the approved plan
    // uppercases later. Compare case-blind so this pass sees them.
    if (String(entry.action).toUpperCase() !== "FILL") continue;
    if (entry.value === undefined || entry.value === null) continue;
    const field = mapped.find((f) => f.id === entry.field_id);
    const options = field?.options ?? [];
    if (!field || options.length < 2) continue;
    if (screenerIsDemographic(field)) continue;
    if (otherFallbacks.some((o) => o.field_id === entry.field_id)) continue;
    const pick = pickOptionLabel(options, String(entry.value));
    if (pick.ok) {
      if (pick.label !== String(entry.value)) {
        entry.reason = `${entry.reason}; placed onto "${pick.label}"`;
        entry.value = pick.label;
      }
      continue;
    }
    const other = findOtherOption(options);
    if (!other) continue; // no escape hatch — fill-time refuses honestly
    const intended = String(entry.value);
    entry.value = other;
    entry.reason = `${entry.reason}; value "${intended.slice(0, 40)}" not on the control's list — using the form's own "${other}"`;
    otherFallbacks.push({
      field_id: entry.field_id,
      label: entry.label,
      chose: other,
      intended,
    });
  }

  const approvedPlan = toApprovedFillPlan(plan.entries);
  adapter.setFillContext(plan.entries, fields);
  adapter.setApprovedFillPlan(approvedPlan, profile);
  // Lever/Ashby rewrite the plan during setApprovedFillPlan (full-name
  // composition) — report the plan the adapter will actually execute.
  const composed =
    (
      adapter as { getApprovedFillPlan?: () => ApprovedFillPlan | null }
    ).getApprovedFillPlan?.() ?? approvedPlan;
  return { adapter, plan, approvedPlan: composed, fields, otherFallbacks };
}

export async function runApplicationFill(input: {
  url: string;
  html: string;
  execute: boolean;
  profile?: PublicProfile;
  resumePath?: string;
  coverLetterPath?: string;
  resetAfter?: boolean;
  artifactName?: string;
  /**
   * When set, textareas classified as essays are filled from human-authored
   * application_answers rows (resume-essay). This is the only essay path;
   * the approved plan continues to reject textareas unconditionally.
   */
  includeHumanEssays?: { db: Db; applicationId: string };
}): Promise<ApplicationFillReport> {
  const notes: string[] = [];
  const { adapter, plan, approvedPlan, fields } =
    await planApplicationFill(input);

  if (!input.execute) {
    notes.push("plan_only — set --execute with FORM_FILL_ENABLED=true and DRY_RUN=false to mutate");
    const report: ApplicationFillReport = {
      mode: "plan_only",
      ats: adapter.id,
      url: input.url,
      plan,
      approved_plan: approvedPlan,
      submit_attempted: false,
      notes,
    };
    return persistFillReport(report, input.artifactName ?? "plan");
  }

  assertFormFillAllowed("applicationFiller.execute");

  return withFixtureHtmlPage(input.html, async (page) => {
    const fill = await adapter.fill(page, approvedPlan.answers);

    let essayFill: FillResult | undefined;
    if (input.includeHumanEssays) {
      const { db, applicationId } = input.includeHumanEssays;
      const essayEntries = buildHumanEssayEntries(db, applicationId, fields);
      if (essayEntries.length > 0 && adapter.id !== "greenhouse") {
        notes.push(
          `essay answers present but ${adapter.id} essay fill is not wired — left unfilled for human review`,
        );
      } else if (essayEntries.length > 0) {
        const fieldMeta = new Map<string, FieldMeta>(
          fields.map((f) => {
            const meta: FieldMeta = { type: f.type };
            if (f.name) meta.name = f.name;
            if (f.inputId) meta.inputId = f.inputId;
            return [f.id, meta] as const;
          }),
        );
        essayFill = await greenhouseFillEssays(page, essayEntries, fieldMeta, db);
        notes.push(
          `human essay answers filled: ${essayFill.filled.length} (source: resume-essay)`,
        );
      }
    }

    const verify = await adapter.verify(page, approvedPlan.answers);
    const uploads = [];
    if (input.resumePath) {
      uploads.push(await adapter.uploadResume(page, input.resumePath));
    }
    if (input.coverLetterPath) {
      if (adapter.uploadCoverLetter) {
        uploads.push(
          await adapter.uploadCoverLetter(page, input.coverLetterPath),
        );
      } else {
        notes.push(
          `cover letter skipped — ${adapter.id} has no cover-letter file input`,
        );
      }
    }
    let reset;
    if (input.resetAfter) {
      reset = await adapter.resetForm(page);
    }
    notes.push("submit not called — Phase 5 forbids submission");
    const report: ApplicationFillReport = {
      mode: "executed",
      ats: adapter.id,
      url: input.url,
      plan,
      approved_plan: approvedPlan,
      fill,
      ...(essayFill ? { essay_fill: essayFill } : {}),
      verify,
      ...(uploads.length ? { uploads } : {}),
      ...(reset ? { reset } : {}),
      submit_attempted: false,
      notes,
    };
    return persistFillReport(report, input.artifactName ?? "execute");
  });
}

export async function runAtsFixtureFill(
  name: AtsFixtureName,
  opts: {
    execute: boolean;
    profile?: PublicProfile;
    resumePath?: string;
    coverLetterPath?: string;
    resetAfter?: boolean;
    includeHumanEssays?: { db: Db; applicationId: string };
  },
): Promise<ApplicationFillReport> {
  if (!FILLABLE_FIXTURE_NAMES.includes(name)) {
    throw new Error(
      `Execute/fill fixtures are limited to ${FILLABLE_FIXTURE_NAMES.join("/")} (got "${name}"). Use ats:inspect for other fixtures.`,
    );
  }
  const fixture = loadAtsFixture(name);
  return runApplicationFill({
    ...fixture,
    execute: opts.execute,
    ...(opts.profile ? { profile: opts.profile } : {}),
    ...(opts.resumePath ? { resumePath: opts.resumePath } : {}),
    ...(opts.coverLetterPath ? { coverLetterPath: opts.coverLetterPath } : {}),
    ...(opts.includeHumanEssays
      ? { includeHumanEssays: opts.includeHumanEssays }
      : {}),
    resetAfter: opts.resetAfter ?? false,
    artifactName: name,
  });
}

function persistFillReport(
  report: ApplicationFillReport,
  name: string,
): ApplicationFillReport {
  const cfg = getConfig();
  const outDir = path.join(cfg.artifactsDir, "ats-fill", name);
  fs.mkdirSync(outDir, { recursive: true });
  const reportPath = path.join(
    outDir,
    report.mode === "plan_only" ? "fill-plan.json" : "fill-report.json",
  );

  if (report.mode === "executed") {
    const planEntries = (
      report.approved_plan?.entries ?? report.plan.entries
    ).map((e) => {
      const base = {
        field_id: e.field_id,
        label: e.label,
        type: e.type as string,
        canonical_field: e.canonical_field ?? null,
        action: String(e.action),
        value: e.value,
        reason: e.reason,
      };
      if (
        "approved" in e &&
        typeof (e as { approved?: boolean }).approved === "boolean"
      ) {
        return {
          ...base,
          approved: (e as { approved: boolean }).approved,
        };
      }
      return base;
    });
    recordFillRun({
      mode: "executed",
      source: "fixture",
      ats: report.ats,
      job_url: report.url,
      mutation_attempted: true,
      validation_level: report.verify?.passed
        ? "FIXTURE_CONFIRMED"
        : "UNVERIFIED",
      fillable_count:
        report.approved_plan?.fillable_count ?? report.plan.fillable_count,
      skipped_count:
        report.approved_plan?.skipped_count ?? report.plan.skipped_count,
      report_artifact_relpath: path.relative(cfg.artifactsDir, reportPath),
      notes: report.notes,
      plan_entries: planEntries,
      fill: report.fill ?? null,
      verify: report.verify ?? null,
      uploads: report.uploads ?? null,
      heal: null,
    });
  }

  const redacted = redactFillReportForArtifact({
    ...report,
    written_at: new Date().toISOString(),
  });
  writeJsonAtomic(reportPath, redacted);
  return { ...report, report_path: reportPath };
}
