import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadRoleFocus, roleFocusVerdict } from "../../src/discovery/roleFocus.js";
import { evaluateEligibility } from "../../src/jobright/eligibility.js";

/**
 * Operator 2026-11-07: "really focus on SWE / data science roles vs
 * finance / consulting / robotics / systems engineering etc." The registry's
 * role / exclude terms already gated the board sweep; the JobRight feed
 * never read them. One definition now serves both paths.
 */
describe("role focus (UNIT_CONFIRMED)", () => {
  const focus = {
    roleTerms: ["software", "engineer", "data", "machine learning", "swe"],
    excludeTerms: ["robotics", "systems engineer", "consulting", "finance", "quant"],
  };

  it("a title fits when it names a role term and no exclude term; exclude wins", () => {
    expect(roleFocusVerdict("Software Engineer Intern", focus).fit).toBe(true);
    expect(roleFocusVerdict("Data Science Intern - Summer 2027", focus).fit).toBe(true);
    expect(roleFocusVerdict("Robotics Software Engineer Intern", focus).fit).toBe(false);
    expect(roleFocusVerdict("Systems Engineer Intern", focus).fit).toBe(false);
    expect(roleFocusVerdict("Finance Intern", focus).fit).toBe(false);
    expect(roleFocusVerdict("Strategy Consulting Summer Analyst", focus).fit).toBe(false);
    expect(roleFocusVerdict("Marketing Intern", focus).fit).toBe(false);
    // word boundaries: "Quantum" is not "quant"
    expect(roleFocusVerdict("Quantum Software Engineer Intern", focus).fit).toBe(true);
  });

  it("no terms means no gate", () => {
    expect(roleFocusVerdict("Marketing Intern", { roleTerms: [], excludeTerms: [] }).fit).toBe(true);
  });

  it("reads the registry's top-level terms and tolerates a missing file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jaa-role-focus-"));
    const file = path.join(dir, "boards.json");
    fs.writeFileSync(file, JSON.stringify({ role_terms: ["Software", " data "], exclude_terms: ["Finance"], boards: [] }));
    expect(loadRoleFocus(file)).toEqual({ roleTerms: ["software", "data"], excludeTerms: ["finance"] });
    expect(loadRoleFocus(path.join(dir, "missing.json"))).toEqual({ roleTerms: [], excludeTerms: [] });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the JobRight eligibility path rejects an off-focus title and passes a software one", () => {
    const base = { employmentType: "Internship", description: "Summer internship.", location: "Austin, TX", roleFocus: focus };
    const off = evaluateEligibility({ ...base, role: "Systems Engineering Intern" });
    expect(off.checks.find((c) => c.name === "role_focus")?.result).toBe(false);
    expect(off.eligible).toBe(false);
    const on = evaluateEligibility({ ...base, role: "Software Engineering Intern" });
    expect(on.checks.find((c) => c.name === "role_focus")?.result).toBe(true);
    // Without a focus the check is absent, as before.
    const none = evaluateEligibility({ ...base, roleFocus: null, role: "Systems Engineering Intern" });
    expect(none.checks.find((c) => c.name === "role_focus")).toBeUndefined();
  });
});
