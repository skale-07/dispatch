import { describe, expect, it } from "vitest";
import { evaluateEligibility } from "../../src/jobright/eligibility.js";

const gradCheck = (description: string) =>
  evaluateEligibility({ role: "Software Engineering Intern", employmentType: "Internship", description, location: "Costa Mesa, CA" })
    .checks.find((c) => c.name === "hard_exclusion:grad_students_only");

/**
 * Night36 (2026-10-19): "pursuing a bachelor's or master's degree" rejected
 * Anduril, Stryker, Fox and PDT Partners — the bare word "master" was a hard
 * exclusion. Only graduate-ONLY wording excludes an undergraduate.
 */
describe("grad_students_only hard exclusion (UNIT_CONFIRMED)", () => {
  it.each([
    "Must be pursuing a bachelor's or master's degree in Electrical Engineering or a related field",
    "Currently pursuing a Bachelor's, Master's, or PhD in Computer Science",
    "Open to undergraduate and graduate students. Master's students welcome.",
    "Pursuing a BS or MS in Computer Science",
  ])("%s keeps an undergraduate eligible", (d) => {
    const c = gradCheck(d);
    expect(c?.result).toBe(true);
  });

  it.each([
    "PhD only.",
    "Graduate students only",
    "Must be currently enrolled in a Master's program",
    "Currently pursuing a PhD degree in Machine Learning",
    "Master's degree required",
    "Open to current MS students",
  ])("%s excludes an undergraduate", (d) => {
    expect(gradCheck(d)?.result).toBe(false);
  });

  it("the legacy phase-3 case still rejects", () => {
    const bad = evaluateEligibility({
      role: "Staff Software Engineer",
      employmentType: "Full-time",
      description: "Requires 5+ years of professional experience. PhD only.",
    });
    expect(bad.eligible).toBe(false);
  });
});
