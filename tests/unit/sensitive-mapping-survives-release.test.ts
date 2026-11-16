import { describe, expect, it } from "vitest";
import { releaseUnplaceableProfileMappings } from "../../src/applications/applicationFiller.js";
import { isDemographicsField } from "../../src/applications/essayDetector.js";
import { parsePublicProfile } from "../../src/candidate/publicProfile.js";
import type { MappedField } from "../../src/applications/fieldNormalization.js";

/**
 * Live Point72 / Greenhouse (VM lanes 2026-11-06): "Have you served in the
 * military?" mapped to veteran_status, but the label names no self-ID word,
 * so the plan read it as a profile question, found nothing in the PUBLIC
 * profile, released the mapping and handed it to the predict tier — which
 * rightly refuses self-ID. Five submits were withheld on one question.
 */
describe("a sensitive canonical is demographic by mapping, not by label (UNIT_CONFIRMED)", () => {
  const profile = parsePublicProfile({ legal_name: { first: "Ada", last: "Lovelace" }, email: "ada@example.com" });
  const field = (over: Partial<MappedField>): MappedField => ({
    id: "q1",
    label: "Have you served in the military?",
    type: "select",
    required: true,
    options: ["Select...", "Yes", "No"],
    canonical_field: "veteran_status",
    mapping_confidence: "medium",
    ...over,
  });

  it("the mapping survives the public-profile release pass", () => {
    const mapped = [field({}), field({ id: "q2", label: "Do you hold a second job?", canonical_field: "current_company" })];
    releaseUnplaceableProfileMappings(mapped, profile);
    expect(mapped[0]?.canonical_field).toBe("veteran_status");
    // An ordinary profile canonical the profile does not hold is still released (Intel 2026-09-14).
    expect(mapped[1]?.canonical_field).toBeNull();
  });

  it("a lone radio member never takes a profile text fact, nor a Yes unless its own label is the Yes (live Gem 2026-11-06)", () => {
    const withJob = parsePublicProfile({
      legal_name: { first: "Ada", last: "Lovelace" },
      email: "ada@example.com",
      current_company: "Summer Atlantic Capital",
      work_authorization: "Yes",
    });
    const mapped = [
      field({ id: "r1", type: "radio", options: [], label: "Non-citizen allowed to work for CURRENT employer only", canonical_field: "current_company" }),
      field({ id: "r2", type: "radio", options: [], label: "Non-citizen seeking work authorization", canonical_field: "work_authorization" }),
      field({ id: "r3", type: "radio", options: [], label: "Yes", canonical_field: "work_authorization" }),
      field({ id: "r4", type: "text", options: [], label: "Current employer", canonical_field: "current_company" }),
      field({ id: "c1", type: "checkbox", options: [], label: "I am authorized to work in the United States", canonical_field: "work_authorization" }),
    ];
    releaseUnplaceableProfileMappings(mapped, withJob);
    expect(mapped[0]?.canonical_field).toBeNull();
    expect(mapped[1]?.canonical_field).toBeNull();
    expect(mapped[2]?.canonical_field).toBe("work_authorization");
    expect(mapped[3]?.canonical_field).toBe("current_company");
    expect(mapped[4]?.canonical_field).toBe("work_authorization");
  });

  it("a select already answering Yes/No never keeps a text profile fact (live Amgen wd1 2026-11-12)", () => {
    const withMajor = parsePublicProfile({
      legal_name: { first: "Ada", last: "Lovelace" },
      email: "ada@example.com",
      major: "Computer Science",
      work_authorization: "Yes",
    });
    const mapped = [
      // Harvest failed (no options) but the control shows its current answer.
      field({ id: "s1", options: [], currentValue: "No", label: "Are you currently enrolled in a program within a scientific field of study?", canonical_field: "major" }),
      // A yes/no-valued fact may stay on a yes/no select.
      field({ id: "s2", options: [], currentValue: "Yes", label: "Are you authorized to work in the US?", canonical_field: "work_authorization" }),
      // A real text select keeps its fact.
      field({ id: "s3", options: ["Select One", "Computer Science", "Economics"], currentValue: "Select One", label: "Field of study", canonical_field: "major" }),
    ];
    releaseUnplaceableProfileMappings(mapped, withMajor);
    expect(mapped[0]?.canonical_field).toBeNull();
    expect(mapped[1]?.canonical_field).toBe("work_authorization");
    expect(mapped[2]?.canonical_field).toBe("major");
  });

  it("isDemographicsField reads the canonical before the label", () => {
    expect(isDemographicsField(field({}))).toBe(true);
    expect(isDemographicsField(field({ canonical_field: null, label: "Have you served in the military?" }))).toBe(false);
  });
});
