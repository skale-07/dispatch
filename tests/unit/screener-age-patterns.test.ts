import { describe, expect, it } from "vitest";
import { matchScreenerKey } from "../../src/candidate/screenerMatch.js";
import { isAgeEligibilityQuestion } from "../../src/applications/essayAutofill.js";
import { isCaptureWorthyQuestion } from "../../src/applications/screenerPredictionLlm.js";

/**
 * Live Catalent Workday 2026-11-08 (VM lanes, app 4f62a631): the REQUIRED
 * "Are you over the age of 18?" listbox matched no bank key — the registry
 * only knew "over 18" — so nothing was planned and the page refused Next.
 * The key is direction-aware: an "under 18" question must never take its
 * Yes.
 */
describe("age_over_18 registry patterns (UNIT_CONFIRMED)", () => {
  it("matches the common phrasings of an at-least-18 question", () => {
    for (const label of [
      "Are you over the age of 18?",
      "Are you over 18?",
      "Are you at least 18 years old?",
      "Are you at least eighteen years of age?",
      "Are you 18 years of age or older?",
      "Are you 18 or older?",
      "Are you 18+ years of age?",
      "I am older than 18",
    ]) {
      expect(matchScreenerKey(label)?.key, label).toBe("age_over_18");
    }
  });
  it("the age-eligibility fence lets the same phrasings reach the bank (live Catalent 2026-11-13: the question never became a screener candidate)", () => {
    for (const label of ["Are you over the age of 18?", "Are you at least 18 years old?", "Are you 18 years of age or older?"]) {
      expect(isAgeEligibilityQuestion(label), label).toBe(true);
      expect(isCaptureWorthyQuestion({ label, type: "select", options: ["Yes", "No"], required: true }), label).toBe(true);
    }
    expect(isAgeEligibilityQuestion("What is your date of birth?")).toBe(false);
  });

  it("never claims an under-18 or unrelated question", () => {
    for (const label of ["Are you under the age of 18?", "Are you under 18?", "How many years of experience do you have?"]) {
      expect(matchScreenerKey(label)?.key, label).not.toBe("age_over_18");
    }
  });
});
