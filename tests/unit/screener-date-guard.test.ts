import { describe, expect, it } from "vitest";
import { parseScreenerBank } from "../../src/candidate/screeners.js";
import { asksForDate, resolveScreenerForField } from "../../src/candidate/screenerMatch.js";
import { isAgeEligibilityQuestion } from "../../src/applications/essayAutofill.js";
import { isCaptureWorthyQuestion } from "../../src/applications/screenerPredictionLlm.js";

/**
 * Live Danaher + Intel Workday (VM lanes 2026-11-06): "Are you 18 years of
 * age or older?" has a deterministic bank answer (age_over_18) yet the bare
 * "age" in SENSITIVE_QUESTION kept it out of the screener candidates and
 * both rows parked with the question unanswered.
 */
describe("the 18-or-older eligibility question is a screener, not a demographic (UNIT_CONFIRMED)", () => {
  it("is recognised in its live phrasings and never with a sensitive word beside it", () => {
    expect(isAgeEligibilityQuestion("Are you 18 years of age or older?")).toBe(true);
    expect(isAgeEligibilityQuestion("1) * As of today's date, are you 18 years of age or older?")).toBe(true);
    expect(isAgeEligibilityQuestion("Are you at least 18 years old?")).toBe(true);
    expect(isAgeEligibilityQuestion("What is your age?")).toBe(false);
    expect(isAgeEligibilityQuestion("Date of birth")).toBe(false);
    expect(isAgeEligibilityQuestion("Are you 18 or older and a veteran?")).toBe(false);
  });
  it("is a capture-worthy screener candidate while a bare age question stays fenced", () => {
    expect(isCaptureWorthyQuestion({ label: "Are you 18 years of age or older?", type: "select", options: ["Yes", "No"] })).toBe(true);
    expect(isCaptureWorthyQuestion({ label: "What is your age?", type: "text" })).toBe(false);
    expect(isCaptureWorthyQuestion({ label: "Date of birth", type: "text" })).toBe(false);
  });
});

/**
 * Live Intel Workday (VM lanes 2026-11-06): "Please indicate the specific
 * date you anticipate you'd be available to start a fulltime internship"
 * matched the yes/no screener availability_full_time, "Yes" went to a
 * month/day/year widget, the widget refused it and the page refused Next
 * on every pass. A question that wants a DATE never takes a yes/no bank
 * answer; left unmapped it reaches the predict tier as a free answer.
 */
describe("a date question never takes a yes/no screener answer (UNIT_CONFIRMED)", () => {
  const bank = parseScreenerBank({ version: 1, answers: { availability_full_time: "Yes", age_over_18: "Yes" } });
  const dateLabel = "Please indicate the specific date you anticipate you’d be available to start a fulltime internship.";

  it("recognises the shapes that ask for a calendar date", () => {
    expect(asksForDate(dateLabel)).toBe(true);
    expect(asksForDate("Expected graduation date")).toBe(true);
    expect(asksForDate("What date are you available to start? (MM/DD/YYYY)")).toBe(true);
    expect(asksForDate("Earliest start date")).toBe(true);
    expect(asksForDate("Are you available to work full-time for the summer?")).toBe(false);
    expect(asksForDate("Are you 18 years of age or older?")).toBe(false);
    expect(asksForDate("Is your resume up to date?")).toBe(false);
  });

  it("leaves the date question unmapped and still answers the yes/no one", () => {
    expect(resolveScreenerForField({ label: dateLabel, type: "text" }, bank)).toBeNull();
    const yn = resolveScreenerForField(
      { label: "Are you available to work full-time for the summer?", type: "select", options: ["Yes", "No"] },
      bank,
    );
    expect(yn).toMatchObject({ status: "fill", value: "Yes" });
  });
});
