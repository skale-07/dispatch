import type { ProfileDraft } from "../contract.js";
import { ONBOARDING_STEPS, type StepSlug } from "./steps.js";

/**
 * ── What Dispatch still needs, shown from step one ───────────────────
 *
 * The wizard has thirteen steps but only ELEVEN required answers, and
 * before this module the user could not find that out until the very last
 * screen, where complete_my_onboarding() finally named what was missing
 * in raw column names. Personas tested 2026-09-18 all stalled on the same
 * thing: no visible finish line, and no way to tell a step they must do
 * from a step they may skip.
 *
 * So this is the CLIENT-SIDE MIRROR of that server function
 * (supabase/migrations/20260911000300_user_documents.sql
 * §complete_my_onboarding) — same eleven checks, same keys, so the
 * server's `missing[]` maps onto these entries one for one and the Review
 * step can render it as words with a link instead of monospace jargon.
 *
 * It is advisory only. The SERVER still decides completeness and is the
 * only thing that stamps onboarding_completed_at; nothing here ever
 * writes, and a disagreement is always resolved in the server's favour
 * (ReviewStep renders the server's list, not this one).
 *
 * Pure on purpose — no React, no Supabase — so it is unit-testable and
 * the step registry stays the single source of which step owns what.
 */

/** The server's own key for each requirement (match, don't paraphrase). */
export type RequirementKey =
  | "legal_first_name"
  | "legal_last_name"
  | "phone"
  | "location_city"
  | "location_country"
  | "education"
  | "resume"
  | "work_authorization"
  | "needs_sponsorship"
  | "about_me"
  | "job_preferences.titles";

export type Requirement = {
  /** Verbatim from complete_my_onboarding()'s missing[] vocabulary. */
  key: RequirementKey;
  /** What it is, in words a first-time user reads without help. */
  label: string;
  /** Why a headless engine cannot proceed without it. */
  why: string;
  step: StepSlug;
};

/** The eleven things a headless run cannot ask about later. */
export const REQUIREMENTS: readonly Requirement[] = [
  {
    key: "legal_first_name",
    label: "Legal first name",
    why: "every employer form asks for it",
    step: "identity",
  },
  {
    key: "legal_last_name",
    label: "Legal last name",
    why: "every employer form asks for it",
    step: "identity",
  },
  {
    key: "phone",
    label: "Phone number",
    why: "most forms will not submit without one",
    step: "contact",
  },
  { key: "location_city", label: "City", why: "forms ask where you are", step: "contact" },
  {
    key: "location_country",
    label: "Country",
    why: "forms ask where you are",
    step: "contact",
  },
  {
    key: "education",
    label: "One school",
    why: "nearly every form has an education section",
    step: "education",
  },
  {
    key: "resume",
    label: "A resume PDF",
    why: "there is nothing to attach without one",
    step: "documents",
  },
  {
    key: "work_authorization",
    label: "Work authorization",
    why: "never guessed — forms get exactly your answer",
    step: "eligibility",
  },
  {
    key: "needs_sponsorship",
    label: "Sponsorship yes/no",
    why: "never guessed — forms get exactly your answer",
    step: "eligibility",
  },
  {
    key: "about_me",
    label: "About you, 80+ characters",
    why: "open-ended questions are answered from this and nothing else",
    step: "about",
  },
  {
    key: "job_preferences.titles",
    label: "At least one role you want",
    why: "this is what gets searched for",
    step: "preferences",
  },
];

/** Same shape as the server's check, from the draft the wizard holds. */
function isMet(
  requirement: Requirement,
  draft: ProfileDraft,
  resumeCount: number | null,
): boolean {
  switch (requirement.key) {
    case "legal_first_name":
      return draft.legal_first_name.trim() !== "";
    case "legal_last_name":
      return draft.legal_last_name.trim() !== "";
    case "phone":
      return draft.phone.trim() !== "";
    case "location_city":
      return draft.location_city.trim() !== "";
    case "location_country":
      return draft.location_country.trim() !== "";
    // draftToRow writes education[0] only when the primary school is
    // filled; a school typed only under "other schools" counts too.
    case "education":
      return (
        draft.school.trim() !== "" || draft.more_education.some((e) => e.school.trim() !== "")
      );
    // Unknown (the documents read failed) reads as NOT met: the honest
    // default for a brand-new account, and the step says so itself.
    case "resume":
      return (resumeCount ?? 0) > 0;
    case "work_authorization":
      return draft.work_authorization !== "";
    case "needs_sponsorship":
      return draft.needs_sponsorship !== "";
    // The server's floor is 80 characters, on the trimmed value.
    case "about_me":
      return draft.about_me.trim().length >= 80;
    case "job_preferences.titles":
      return draft.titles
        .split(",")
        .map((s) => s.trim())
        .some((s) => s.length > 0);
  }
}

export type Readiness = {
  met: number;
  total: number;
  /** In wizard order, so "what's next" is the first entry. */
  unmet: readonly Requirement[];
  percent: number;
  ready: boolean;
};

export function readiness(draft: ProfileDraft, resumeCount: number | null): Readiness {
  const unmet = REQUIREMENTS.filter((r) => !isMet(r, draft, resumeCount));
  const total = REQUIREMENTS.length;
  const met = total - unmet.length;
  return {
    met,
    total,
    unmet,
    percent: Math.round((met / total) * 100),
    ready: unmet.length === 0,
  };
}

/**
 * A step's state for the rail:
 * - "todo"     owns a requirement that is not answered yet
 * - "done"     owns requirements and every one is answered
 * - "optional" owns none — genuinely skippable, and now says so
 */
export type StepState = "todo" | "done" | "optional";

export function stepState(
  slug: StepSlug,
  draft: ProfileDraft,
  resumeCount: number | null,
): StepState {
  const mine = REQUIREMENTS.filter((r) => r.step === slug);
  if (mine.length === 0) return "optional";
  return mine.every((r) => isMet(r, draft, resumeCount)) ? "done" : "todo";
}

/** Requirements a step owns, for its own "what this step is for" line. */
export function requirementsOn(slug: StepSlug): readonly Requirement[] {
  return REQUIREMENTS.filter((r) => r.step === slug);
}

/**
 * Whether a step may honestly be told "skip it and nothing breaks".
 *
 * Owning no requirement is not enough. Review owns none — it is where
 * completion is REQUESTED — so calling it optional invited the user to
 * skip the only screen that finishes onboarding (caught in the browser
 * pass, 2026-09-18). Anything that is an action rather than an answer
 * belongs on this exception list.
 */
export function isSkippable(slug: StepSlug): boolean {
  if (slug === "review") return false;
  return requirementsOn(slug).length === 0;
}

/**
 * The next step that still owns an unanswered requirement, skipping the
 * optional ones — the "I want to be done" path. Wraps from the current
 * position so it always points forward when there is anything ahead.
 */
export function nextTodoStep(
  from: StepSlug,
  draft: ProfileDraft,
  resumeCount: number | null,
): StepSlug | null {
  const order = ONBOARDING_STEPS.map((s) => s.slug);
  const here = order.indexOf(from);
  const todo = (slug: StepSlug): boolean => stepState(slug, draft, resumeCount) === "todo";
  const ahead = order.slice(here + 1).find(todo);
  if (ahead) return ahead;
  const behind = order.slice(0, Math.max(here, 0)).find(todo);
  return behind ?? null;
}

/** Map the server's verbatim missing[] entry onto a requirement. */
export function requirementForServerKey(key: string): Requirement | null {
  return REQUIREMENTS.find((r) => r.key === key) ?? null;
}

/* ── phases: thirteen numbers are demoralising, five names are not ───── */

export type Phase = { title: string; slugs: readonly StepSlug[] };

/**
 * Grouping only — the step ORDER and the registry are unchanged (the
 * engine coverage gate and the resume-later bookmark both key on them).
 * Every slug appears in exactly one phase; readiness.test.ts checks that.
 */
export const PHASES: readonly Phase[] = [
  { title: "You", slugs: ["identity", "contact"] },
  { title: "Background", slugs: ["education", "experience", "documents"] },
  { title: "Form answers", slugs: ["eligibility", "compensation", "about"] },
  { title: "Extras & targets", slugs: ["self-id", "persona", "integrations", "preferences"] },
  { title: "Finish", slugs: ["review"] },
];

export function phaseOf(slug: StepSlug): { phase: Phase; index: number } | null {
  const index = PHASES.findIndex((p) => p.slugs.includes(slug));
  return index < 0 ? null : { phase: PHASES[index]!, index };
}
