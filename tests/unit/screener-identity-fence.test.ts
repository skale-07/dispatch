import { describe, expect, it } from "vitest";
import {
  findCustomScreenerMatch,
  isIdentityFieldLabel,
} from "../../src/candidate/screenerMatch.js";
import { screenerKeyLabelIncompatible } from "../../src/candidate/screenerMatch.js";
import type { ScreenerAnswerBank } from "../../src/candidate/screeners.js";

/**
 * Night36 (2026-10-19, Northrop Grumman Workday): the Yes/No custom entry
 * "Have you added your full legal name and surname…" = No had "Legal Name"
 * and "Full Name" compounded onto it, and the next plan typed "No" over the
 * first-name input. Identity fields are profile data, never screeners.
 */
describe("identity field labels are never custom screeners (UNIT_CONFIRMED)", () => {
  it.each([
    "Legal Name",
    "Full Name",
    "First Name",
    "Last Name",
    "Preferred Name (Optional)",
    "Preferred First Name",
    "Your Full Legal Name",
    "Email Address",
    "Phone Number",
    "Street Address",
    "City",
    "Zip Code",
    "Date of Birth",
  ])("%s is an identity field", (label) => {
    expect(isIdentityFieldLabel(label)).toBe(true);
  });

  it.each([
    "Have you added your full legal name and surname (including any middle names)?",
    "I have a preferred name",
    "Name of the firm you interned at",
    "What is your preferred pronoun?",
    "City of the office you want to work in",
    "How did you hear about us?",
  ])("%s is a question, not an identity field", (label) => {
    expect(isIdentityFieldLabel(label)).toBe(false);
  });

  it("a bare name label never resolves to a custom entry, even one that stored it", () => {
    const bank: ScreenerAnswerBank = {
      version: 1,
      answers: {},
      custom: {
        full_legal_name_added: {
          answer: "No",
          labels: [
            "Have you added your full legal name and surname (including any middle names)?",
            "Legal Name",
          ],
          promoted_at: "2026-10-19T22:27:35.669Z",
        },
      },
    };
    expect(findCustomScreenerMatch("Legal Name", bank)).toBeNull();
    expect(findCustomScreenerMatch("Full Name", bank)).toBeNull();
    const real = findCustomScreenerMatch(
      "Have you added your full legal name and surname (including any middle names)?",
      bank,
    );
    expect(real?.key).toBe("full_legal_name_added");
  });
});

describe("clearance and work authorization never share a bank entry (UNIT_CONFIRMED)", () => {
  // Live Raft / Greenhouse (VM lanes 2026-11-06).
  it("refuses the clearance question on an authorization key, and the reverse", () => {
    expect(screenerKeyLabelIncompatible("us_work_authorization_status", "What is your current or most recent security clearance status?")).toBe(true);
    expect(screenerKeyLabelIncompatible("us_work_authorization_status", "What is your current U.S. work authorization status?")).toBe(false);
    expect(screenerKeyLabelIncompatible("security_clearance", "Are you authorized to work in the United States?")).toBe(true);
    expect(screenerKeyLabelIncompatible("security_clearance", "Do you hold an active security clearance?")).toBe(false);
  });
});
