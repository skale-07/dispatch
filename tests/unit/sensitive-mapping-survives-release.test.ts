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

  it("isDemographicsField reads the canonical before the label", () => {
    expect(isDemographicsField(field({}))).toBe(true);
    expect(isDemographicsField(field({ canonical_field: null, label: "Have you served in the military?" }))).toBe(false);
  });
});
