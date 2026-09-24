import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EMPTY_PROFILE, type ProfileDraft } from "../../frontend/src/public/contract.js";
import {
  PHASES,
  REQUIREMENTS,
  isSkippable,
  nextTodoStep,
  phaseOf,
  readiness,
  requirementForServerKey,
  requirementsOn,
  stepState,
} from "../../frontend/src/public/onboarding/readiness.js";
import { ONBOARDING_STEPS } from "../../frontend/src/public/onboarding/steps.js";

/**
 * readiness.ts is the wizard's client-side mirror of the SERVER's
 * completeness check (complete_my_onboarding). A mirror that drifts is
 * worse than no mirror: it would promise a user they are done and then
 * have the server refuse, or hide a requirement the server enforces.
 *
 * So the first test parses the migration and asserts the two agree on
 * exactly which keys exist — add a check to the SQL and this fails until
 * readiness.ts learns it. The rest pin the behaviour the UI depends on.
 * UNIT_CONFIRMED.
 */

const ROOT = path.resolve(__dirname, "..", "..");
const MIGRATION = path.join(
  ROOT,
  "supabase",
  "migrations",
  "20260911000300_user_documents.sql",
);

/** The keys complete_my_onboarding() can put in missing[], from the SQL. */
function serverMissingKeys(): string[] {
  const sql = fs.readFileSync(MIGRATION, "utf8");
  const body = /create or replace function public\.complete_my_onboarding\(\)([\s\S]*?)\n\$\$;/.exec(
    sql,
  )?.[1];
  expect(body, "complete_my_onboarding() body not found in the migration").toBeTruthy();
  const keys = [...body!.matchAll(/missing \|\| '([^']+)'/g)].map((m) => m[1]!);
  // 'profile' is the "no row at all" sentinel, not a field the wizard asks
  // for — the client always has a draft, so the mirror does not model it.
  return keys.filter((k) => k !== "profile");
}

function filled(overrides: Partial<ProfileDraft> = {}): ProfileDraft {
  return {
    ...EMPTY_PROFILE,
    legal_first_name: "Ada",
    legal_last_name: "Lovelace",
    phone: "+1 415 555 0100",
    location_city: "San Francisco",
    location_country: "United States",
    school: "State University",
    work_authorization: "us_citizen",
    needs_sponsorship: "no",
    about_me: "x".repeat(80),
    titles: "Software Engineer Intern",
    ...overrides,
  };
}

describe("onboarding readiness (UNIT_CONFIRMED)", () => {
  it("mirrors exactly the server's missing[] vocabulary", () => {
    const server = serverMissingKeys().sort();
    const client = REQUIREMENTS.map((r) => r.key).sort();
    expect(client).toEqual(server);
  });

  it("every requirement belongs to a real step that the user can reach", () => {
    const slugs = new Set(ONBOARDING_STEPS.map((s) => s.slug));
    for (const r of REQUIREMENTS) {
      expect(slugs.has(r.step), `${r.key} -> ${r.step}`).toBe(true);
      expect(r.label.length, r.key).toBeGreaterThan(0);
      expect(r.why.length, r.key).toBeGreaterThan(0);
    }
  });

  it("a blank draft owes everything; a filled one owes nothing", () => {
    const empty = readiness(EMPTY_PROFILE, 0);
    expect(empty.met).toBe(0);
    expect(empty.ready).toBe(false);
    expect(empty.unmet).toHaveLength(REQUIREMENTS.length);

    const done = readiness(filled(), 1);
    expect(done.ready).toBe(true);
    expect(done.met).toBe(REQUIREMENTS.length);
    expect(done.percent).toBe(100);
  });

  it("uses the server's own thresholds, not looser ones", () => {
    // about_me: 80 characters, on the TRIMMED value.
    expect(readiness(filled({ about_me: "x".repeat(79) }), 1).ready).toBe(false);
    expect(readiness(filled({ about_me: `  ${"x".repeat(79)}  ` }), 1).ready).toBe(false);
    // titles: a comma list of blanks is not a title.
    expect(readiness(filled({ titles: " , , " }), 1).ready).toBe(false);
    // work authorization / sponsorship: "" is unanswered, never a "no".
    expect(readiness(filled({ work_authorization: "" }), 1).ready).toBe(false);
    expect(readiness(filled({ needs_sponsorship: "" }), 1).ready).toBe(false);
  });

  it("counts a school listed only under 'other schools'", () => {
    const draft = filled({
      school: "",
      more_education: [{ ...EMPTY_PROFILE.more_education[0]!, school: "Community College" }],
    });
    // Guard the fixture: EMPTY_PROFILE has no rows to copy from.
    if (EMPTY_PROFILE.more_education.length === 0) {
      const entry = {
        school: "Community College",
        degree: "",
        field: "",
        grad_year: "",
        grad_month: "",
        start_year: "",
        start_month: "",
        gpa: "",
        additional_fields: "",
      };
      expect(readiness(filled({ school: "", more_education: [entry] }), 1).ready).toBe(true);
      return;
    }
    expect(readiness(draft, 1).ready).toBe(true);
  });

  it("an unknown resume count reads as none — never as satisfied", () => {
    expect(readiness(filled(), null).ready).toBe(false);
    expect(readiness(filled(), null).unmet.map((r) => r.key)).toEqual(["resume"]);
  });

  it("classifies each step as done, todo or genuinely optional", () => {
    const withRequirements = new Set(REQUIREMENTS.map((r) => r.step));
    for (const step of ONBOARDING_STEPS) {
      const blank = stepState(step.slug, EMPTY_PROFILE, 0);
      const full = stepState(step.slug, filled(), 1);
      if (withRequirements.has(step.slug)) {
        expect(blank, step.slug).toBe("todo");
        expect(full, step.slug).toBe("done");
      } else {
        expect(blank, step.slug).toBe("optional");
        expect(full, step.slug).toBe("optional");
      }
      expect(requirementsOn(step.slug).every((r) => r.step === step.slug)).toBe(true);
    }
  });

  it("never invites the user to skip the step that finishes onboarding", () => {
    // Review owns no requirement, so the plain "has no requirements"
    // reading called it optional and offered a skip link off the only
    // screen that can complete onboarding (browser pass 2026-09-18).
    expect(requirementsOn("review")).toHaveLength(0);
    expect(isSkippable("review")).toBe(false);
    // The genuinely skippable ones still say so.
    for (const slug of ["self-id", "persona", "integrations", "compensation"] as const) {
      expect(isSkippable(slug), slug).toBe(true);
    }
    // And a step that owns a requirement is never skippable.
    for (const r of REQUIREMENTS) {
      expect(isSkippable(r.step), r.step).toBe(false);
    }
  });

  it("the skip path walks forward to the next step that still owes something", () => {
    // From step 1 on a blank draft the next thing owed is the contact step.
    expect(nextTodoStep("identity", EMPTY_PROFILE, 0)).toBe("contact");
    // From an optional step it skips the other optional ones.
    expect(nextTodoStep("persona", EMPTY_PROFILE, 0)).toBe("preferences");
    // Nothing owed anywhere: no skip target, so no dead link is rendered.
    expect(nextTodoStep("identity", filled(), 1)).toBe(null);
    // Only something behind: it points back rather than nowhere.
    expect(nextTodoStep("review", filled({ phone: "" }), 1)).toBe("contact");
  });

  it("every step sits in exactly one phase", () => {
    const seen = PHASES.flatMap((p) => p.slugs);
    expect([...seen].sort()).toEqual(ONBOARDING_STEPS.map((s) => s.slug).sort());
    expect(new Set(seen).size).toBe(seen.length);
    for (const step of ONBOARDING_STEPS) {
      expect(phaseOf(step.slug), step.slug).not.toBeNull();
    }
  });

  it("maps a server key to a requirement and refuses to invent one", () => {
    expect(requirementForServerKey("job_preferences.titles")?.step).toBe("preferences");
    expect(requirementForServerKey("resume")?.step).toBe("documents");
    // An unknown key returns null so the UI falls back to showing it verbatim.
    expect(requirementForServerKey("profile")).toBeNull();
    expect(requirementForServerKey("something_new")).toBeNull();
  });

  it("never claims a demographic field is required", () => {
    for (const r of REQUIREMENTS) {
      expect(r.step, r.key).not.toBe("self-id");
      expect(r.key).not.toMatch(/gender|race|ethnic|veteran|disab|pronoun|orientation/i);
    }
  });
});
