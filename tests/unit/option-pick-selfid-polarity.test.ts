import { describe, expect, it } from "vitest";
import {
  isPlainYesNoList,
  pickOptionLabel,
  selfIdStatementPolarity,
} from "../../src/ats/greenhouse/comboboxFill.js";

/**
 * VM lanes 2026-11-06 (live Point72 / Greenhouse): "Have you served in the
 * military?" offers plain Yes / No while the profile holds the OFCCP
 * statement. The statement's polarity answers a bare Yes/No list; a
 * statement list is still matched by its statement.
 */
describe("self-ID statement polarity on a Yes/No list (UNIT_CONFIRMED)", () => {
  it("reads the polarity of veteran / disability statements only", () => {
    expect(selfIdStatementPolarity("i am not a protected veteran")).toBe("no");
    expect(selfIdStatementPolarity("i identify as one or more of the classifications of a protected veteran")).toBe("yes");
    expect(selfIdStatementPolarity("no i do not have a disability")).toBe("no");
    expect(selfIdStatementPolarity("i do not wish to answer")).toBeNull();
    expect(selfIdStatementPolarity("united states")).toBeNull();
  });

  it("recognises a plain Yes/No list, with or without a placeholder or decline row", () => {
    expect(isPlainYesNoList(["Select...", "Yes", "No"])).toBe(true);
    expect(isPlainYesNoList(["Yes", "No", "I don't wish to answer"])).toBe(true);
    expect(isPlainYesNoList(["I am not a protected veteran", "I identify as a protected veteran"])).toBe(false);
    expect(isPlainYesNoList(["Yes", "No", "Maybe", "Later"])).toBe(false);
  });

  it("answers Yes/No from the statement, and keeps statement lists matched by statement", () => {
    expect(pickOptionLabel(["Select...", "Yes", "No"], "I am not a protected veteran")).toMatchObject({ ok: true, label: "No" });
    expect(
      pickOptionLabel(["Yes", "No", "I don't wish to answer"], "I identify as one or more of the classifications of a protected veteran"),
    ).toMatchObject({ ok: true, label: "Yes" });
    expect(
      pickOptionLabel(["I am not a protected veteran", "I identify as one or more of the classifications of a protected veteran"], "I am not a protected veteran"),
    ).toMatchObject({ ok: true, label: "I am not a protected veteran" });
    // A decline statement never becomes a Yes or a No.
    expect(pickOptionLabel(["Yes", "No"], "I don't wish to answer").ok).toBe(false);
  });
});

describe("a finer Asian self-identification answers a coarser race list (UNIT_CONFIRMED)", () => {
  it("picks the exact fine option when offered, else the single bare Asian", () => {
    expect(pickOptionLabel(["Asian", "Black or African American", "White"], "South Asian")).toMatchObject({ ok: true, label: "Asian" });
    expect(pickOptionLabel(["South Asian", "East Asian", "White"], "South Asian")).toMatchObject({ ok: true, label: "South Asian" });
    expect(pickOptionLabel(["Black or African American", "White"], "South Asian").ok).toBe(false);
  });
});

describe("a planned 'I agree' lands on the page's agree-shaped option (UNIT_CONFIRMED)", () => {
  it("picks agree / accept / yes, never a refusal", () => {
    expect(pickOptionLabel(["Select...", "I agree", "I do not agree"], "I agree")).toMatchObject({ ok: true, label: "I agree" });
    expect(pickOptionLabel(["I accept the privacy policy", "I decline"], "I agree")).toMatchObject({ ok: true, label: "I accept the privacy policy" });
    expect(pickOptionLabel(["Yes", "No"], "I agree")).toMatchObject({ ok: true, label: "Yes" });
    expect(pickOptionLabel(["I do not agree", "Decline"], "I agree").ok).toBe(false);
  });
});
