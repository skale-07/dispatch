import { describe, expect, it } from "vitest";
import { buildFillPlan } from "../../src/applications/resolveAnswers.js";
import {
  isYesNoDisclosureQuestion,
  labelAsksForNaOnNo,
} from "../../src/applications/essayDetector.js";
import { parsePublicProfile } from "../../src/candidate/publicProfile.js";
import type { MappedField } from "../../src/applications/fieldNormalization.js";
import type { ScreenerResolution } from "../../src/candidate/screenerMatch.js";

const profile = parsePublicProfile({
  legal_name: { first: "Ada", last: "Lovelace" },
  email: "ada@example.com",
  school: "Johns Hopkins University",
});

function mapped(
  partial: Partial<MappedField> & Pick<MappedField, "id" | "label" | "type">,
): MappedField {
  return {
    required: false,
    name: "",
    canonical_field: null,
    mapping_confidence: "none",
    ...partial,
  } as MappedField;
}

const NON_COMPETE =
  "Have you executed any agreement with your current or prior employer which imposes any restriction, limitation or condition on your work activities or employment (e.g. non-compete, non-solicitation, confidentiality)? If yes, please explain in the space provided here. If no or not applicable, type N/A.";
const CIVIL_ACTION =
  "Are you named in any pending investment-related civil action that could result in a yes answer to any part of the prior question? If yes, please explain.";

/**
 * Night36 (National Life / Greenhouse, 2026-10-19): both questions are
 * required textareas. The plan skip_essay'd them on every run and the submit
 * gate refused "2 required question(s) unanswered" while the bank held
 * non_compete = No all along.
 */
describe("yes/no disclosures rendered as textareas (UNIT_CONFIRMED)", () => {
  it.each([NON_COMPETE, CIVIL_ACTION, "Do you have any conflicts of interest? If so, describe them."])(
    "%s is a disclosure question, not an essay",
    (label) => {
      expect(isYesNoDisclosureQuestion(label)).toBe(true);
    },
  );

  it.each([
    "Why do you want to work here?",
    "Describe a project you are proud of.",
    "Have you ever worked for us before?",
    "If yes, please explain.",
  ])("%s is not a disclosure textarea", (label) => {
    expect(isYesNoDisclosureQuestion(label)).toBe(false);
  });

  it("recognises a label that asks for a literal N/A on No", () => {
    expect(labelAsksForNaOnNo(NON_COMPETE)).toBe(true);
    expect(labelAsksForNaOnNo('If not applicable, enter "N/A"')).toBe(true);
    expect(labelAsksForNaOnNo(CIVIL_ACTION)).toBe(false);
  });

  it("a held No on a 'type N/A' textarea is written as N/A", () => {
    const field = mapped({ id: "question_7985971009", label: NON_COMPETE, type: "textarea", required: true });
    const hit: ScreenerResolution = { status: "fill", key: "non_compete", value: "No", basis: "free_text" };
    const plan = buildFillPlan([field], profile, { screenerResolutions: new Map([[field.id, hit]]) });
    const entry = plan.entries.find((e) => e.field_id === field.id);
    expect(entry?.action).toBe("fill");
    expect(entry?.value).toBe("N/A");
  });

  it("a held No stays No when the label does not ask for N/A", () => {
    const field = mapped({ id: "q2", label: CIVIL_ACTION, type: "textarea", required: true });
    const hit: ScreenerResolution = { status: "fill", key: "custom:civil_action", value: "No", basis: "free_text" };
    const plan = buildFillPlan([field], profile, { screenerResolutions: new Map([[field.id, hit]]) });
    expect(plan.entries.find((e) => e.field_id === field.id)?.value).toBe("No");
  });

  it("a required 'If yes' follow-up whose parent is No takes N/A; an optional one stays empty", () => {
    const parent = mapped({ id: "p", label: "Do you have any upcoming offer deadlines?", type: "text" });
    const hit: ScreenerResolution = { status: "fill", key: "custom:offer_deadlines", value: "No", basis: "exact_option" };
    const req = mapped({ id: "f1", label: "If yes, please provide the applicable deadline or timeline.", type: "text", required: true });
    const opt = mapped({ id: "f2", label: "If yes, please provide the applicable deadline or timeline.", type: "text", required: false });
    const plan = buildFillPlan([parent, req], profile, { screenerResolutions: new Map([[parent.id, hit]]) });
    const e1 = plan.entries.find((e) => e.field_id === "f1");
    expect(e1?.action).toBe("fill");
    expect(e1?.value).toBe("N/A");
    const plan2 = buildFillPlan([parent, opt], profile, { screenerResolutions: new Map([[parent.id, hit]]) });
    expect(plan2.entries.find((e) => e.field_id === "f2")?.action).toBe("skip_empty");
  });
});
