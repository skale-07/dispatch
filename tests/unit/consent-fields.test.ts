import { describe, expect, it } from "vitest";
import {
  buildFillPlan,
  type FillPlanEntry,
} from "../../src/applications/resolveAnswers.js";
import {
  toApprovedFillPlan,
  assertExecutableApprovedEntry,
} from "../../src/applications/approvedFillPlan.js";
import { parsePublicProfile } from "../../src/candidate/publicProfile.js";
import type { MappedField } from "../../src/applications/fieldNormalization.js";
import { isApplicationConsentField } from "../../src/applications/consentFields.js";

const profile = parsePublicProfile({
  legal_name: { first: "Ada", last: "Lovelace" },
  email: "ada@example.com",
});

function mapped(
  partial: Partial<MappedField> & Pick<MappedField, "id" | "label" | "type">,
): MappedField {
  return {
    required: false,
    canonical_field: null,
    mapping_confidence: "none",
    ...partial,
  };
}

function entry(
  fields: MappedField[],
  id: string,
): FillPlanEntry | undefined {
  return buildFillPlan(fields, profile).entries.find((e) => e.field_id === id);
}

describe("application consent checkboxes (UNIT_CONFIRMED)", () => {
  it("auto-fills terms / privacy / certify; skips marketing and unlabeled cards", () => {
    expect(
      isApplicationConsentField({
        type: "checkbox",
        label: "I agree to the privacy policy",
      }),
    ).toBe(true);
    expect(
      isApplicationConsentField({
        type: "checkbox",
        label: "I certify the information is true and complete",
      }),
    ).toBe(true);
    expect(
      isApplicationConsentField({
        type: "checkbox",
        label: "Acknowledge/Confirm",
      }),
    ).toBe(true);
    expect(
      isApplicationConsentField({
        type: "checkbox",
        label:
          "Review our Notice at Collection to learn how we will process your personal data.",
      }),
    ).toBe(true);
    expect(
      isApplicationConsentField({
        type: "checkbox",
        label: "consent[marketing]",
        name: "consent[marketing]",
      }),
    ).toBe(false);
    expect(
      isApplicationConsentField({
        type: "checkbox",
        label: "cards[59debaa2-5176-4710-939f-293b52c27284][field0]",
      }),
    ).toBe(false);

    const fields = [
      mapped({
        id: "tos",
        label: "I agree to the Terms and Conditions",
        type: "checkbox",
      }),
      mapped({
        id: "mkt",
        label: "consent[marketing]",
        name: "consent[marketing]",
        type: "checkbox",
      }),
      mapped({
        id: "card",
        label: "cards[59debaa2-5176-4710-939f-293b52c27284][field0]",
        type: "checkbox",
      }),
    ];
    const tos = entry(fields, "tos")!;
    expect(tos.action).toBe("fill");
    expect(tos.value).toBe(true);
    const approved = toApprovedFillPlan([tos]);
    expect(approved.fillable_count).toBe(1);
    expect(() => assertExecutableApprovedEntry(approved.entries[0]!)).not.toThrow();

    expect(entry(fields, "mkt")?.action).toBe("skip_unmapped");
    expect(entry(fields, "card")?.action).toBe("skip_unmapped");
  });

  // Live Veeva / Lever (VM lanes 2026-11-25): the REQUIRED "Stay Connected"
  // card's single box reads "I understand … marked the sender address above
  // as safe." It planned "No answer-alias mapping" and the submit was
  // withheld on the one box the form itself asked to be ticked.
  it("a lone 'I understand' / safe-sender box is application consent; a choice group is not", () => {
    const veeva = {
      id: "stay",
      label:
        "Stay Connected | To ensure you receive status updates and interview invitations, please add no-reply@hire.lever.co to your safe sender list and check your spam/junk folders regularly.",
      name: "cards[266a07d2-a05e-47ca-83c6-d207fcf5a5a5][field10]",
      type: "checkbox" as const,
      required: true,
      options: [
        "I understand that next steps will be sent via email and I have marked the sender address above as safe.",
      ],
    };
    expect(isApplicationConsentField(veeva)).toBe(true);
    const planned = entry([mapped(veeva)], "stay");
    expect(planned?.action).toBe("fill");
    expect(planned?.value).toBe(true);

    // The box's own text alone carries the acknowledgement.
    // A ROLE-requirement acknowledgement is the operator's answer (the
    // greenhouse on-site box is bank-answerable), not application consent.
    expect(
      isApplicationConsentField({
        type: "checkbox",
        label: "On-site",
        options: ["I understand that this position requires me to work on-site."],
      }),
    ).toBe(false);
    // A PROCESS acknowledgement without the literal "safe sender" still is.
    expect(
      isApplicationConsentField({
        type: "checkbox",
        label: "Communications",
        options: ["I understand that all status updates will be sent to the email address I provided."],
      }),
    ).toBe(true);
    // A choice group is a question even when one option says "I understand".
    expect(
      isApplicationConsentField({
        type: "checkbox",
        label: "How would you like to be contacted?",
        options: ["I understand email is primary", "Phone", "Text"],
      }),
    ).toBe(false);
    // Marketing wording still wins, wherever it sits.
    expect(
      isApplicationConsentField({
        type: "checkbox",
        label: "Updates",
        options: ["I understand I will receive promotional text messages."],
      }),
    ).toBe(false);
  });

  it("checks Acknowledge/Confirm as application consent", () => {
    const ack = entry(
      [
        mapped({
          id: "ack",
          label: "Acknowledge/Confirm",
          type: "checkbox",
          required: true,
        }),
      ],
      "ack",
    );
    expect(ack?.action).toBe("fill");
    expect(ack?.value).toBe(true);
  });

  it("decodes HTML entities so Terms &amp; Conditions auto-check", () => {
    expect(
      isApplicationConsentField({
        type: "checkbox",
        label: "I agree to the Terms &amp; Conditions",
      }),
    ).toBe(true);
    const tos = entry(
      [
        mapped({
          id: "tos_ent",
          label: "I agree to the Terms &amp; Conditions",
          type: "checkbox",
        }),
      ],
      "tos_ent",
    );
    expect(tos?.action).toBe("fill");
    expect(tos?.value).toBe(true);
  });

  it("checks a major checkbox that matches the public profile", () => {
    const withMajor = parsePublicProfile({
      legal_name: { first: "Ada", last: "Lovelace" },
      email: "ada@example.com",
      major: "Applied Mathematics & Statistics",
    });
    const plan = buildFillPlan(
      [
        mapped({
          id: "maj",
          label: "Applied Mathematics & Statistics",
          type: "checkbox",
        }),
        mapped({
          id: "other",
          label: "Electrical Engineering",
          type: "checkbox",
        }),
      ],
      withMajor,
    );
    const maj = plan.entries.find((e) => e.field_id === "maj");
    const other = plan.entries.find((e) => e.field_id === "other");
    expect(maj?.action).toBe("fill");
    expect(maj?.value).toBe(true);
    expect(other?.action).toBe("skip_unmapped");
  });
});

describe("consent pick lists (UNIT_CONFIRMED)", () => {
  // VM lanes 2026-11-06 (live Point72 / Greenhouse): "Privacy *" as a
  // required combobox stayed unanswered and the submit was withheld.
  it("a privacy / terms select is answered with the page's own agree option, verbatim", () => {
    const fields = [
      mapped({ id: "privacy", label: "Privacy *", type: "select", required: true, options: ["Select...", "I agree", "I do not agree"] }),
      mapped({ id: "terms", label: "Do you agree to the terms and conditions?", type: "radio", required: true, options: ["Yes", "No"] }),
      mapped({ id: "mkt", label: "Marketing emails", type: "select", required: false, options: ["Yes", "No"] }),
      mapped({ id: "noagree", label: "Privacy policy", type: "select", required: true, options: ["Option A", "Option B"] }),
    ];
    expect(entry(fields, "privacy")?.action).toBe("fill");
    expect(entry(fields, "privacy")?.value).toBe("I agree");
    expect(entry(fields, "terms")?.value).toBe("Yes");
    expect(entry(fields, "mkt")?.action).not.toBe("fill");
    expect(entry(fields, "noagree")?.action).not.toBe("fill");
  });
});

describe("consent pick list with no options known at plan time (UNIT_CONFIRMED)", () => {
  // Live Point72 / Greenhouse (VM lanes 2026-11-06): "Privacy *" is a
  // text-typed combobox whose options were not harvested before planning.
  it("plans the agreement in plain words; a radio without options stays unplanned", () => {
    const fields = [
      mapped({ id: "privacy", label: "Privacy *", type: "text", required: true }),
      mapped({ id: "privacy_radio", label: "Privacy policy", type: "radio", required: true }),
      mapped({ id: "notes", label: "Anything else?", type: "text", required: false }),
    ];
    expect(entry(fields, "privacy")?.action).toBe("fill");
    expect(entry(fields, "privacy")?.value).toBe("I agree");
    expect(entry(fields, "privacy_radio")?.action).not.toBe("fill");
    expect(entry(fields, "notes")?.value).not.toBe("I agree");
  });
});
