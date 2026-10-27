import { describe, expect, it } from "vitest";
import { safeCustomScreenerKey } from "../../src/candidate/screenersIO.js";
import { parseScreenerBank, screenerDef } from "../../src/candidate/screeners.js";

describe("custom screener keys never collide with the registry (UNIT_CONFIRMED)", () => {
  it("a registry key is suffixed so the bank the promoter writes still parses", () => {
    expect(screenerDef("salary_expectations")).toBeDefined();
    const key = safeCustomScreenerKey("salary_expectations");
    expect(key).toBe("salary_expectations_custom");
    expect(screenerDef(key)).toBeUndefined();
    const bank = parseScreenerBank({
      version: 1,
      answers: {},
      custom: { [key]: { answer: "Flexible", labels: ["What are your salary expectations?"] } },
    });
    expect(Object.keys(bank.custom)).toEqual([key]);
  });

  it("a non-registry key passes through unchanged", () => {
    expect(safeCustomScreenerKey("favorite_junk_food")).toBe("favorite_junk_food");
  });

  it("the suffixed key stays within the 60-char custom key limit", () => {
    const long = "a".repeat(60);
    expect(safeCustomScreenerKey(long)).toBe(long);
    const def = screenerDef("how_heard");
    expect(def).toBeDefined();
    expect(safeCustomScreenerKey("how_heard").length).toBeLessThanOrEqual(60);
  });

  it("the colliding bank shape itself is still rejected by the parser", () => {
    expect(() =>
      parseScreenerBank({
        version: 1,
        answers: {},
        custom: { salary_expectations: { answer: "x", labels: ["Salary expectations"] } },
      }),
    ).toThrow(/collides with a registry key/);
  });
});
