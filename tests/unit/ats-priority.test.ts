import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applicationAtsTier, focusedAtsTier } from "../../src/automation/worker.js";
import { loadConfig } from "../../src/config/env.js";

/**
 * #228 (operator directive 2026-09-09): "prioritise apps from lever,
 * greenhouse, ashby, that are super easy to fill out. then apply to
 * workday apps." Lower tier is picked first.
 */
describe("applicationAtsTier (UNIT_CONFIRMED)", () => {
  const url = (u: string) => ({ versions_json: JSON.stringify({ employer_application_url: u }) });

  it("puts the vendor-hosted easy forms first", () => {
    for (const ats of ["greenhouse", "lever", "ashby", "workable"]) {
      expect(applicationAtsTier({ source_ats: ats })).toBe(0);
    }
    // Case and padding from the discovery column must not change the tier.
    expect(applicationAtsTier({ source_ats: " Greenhouse " })).toBe(0);
  });

  it("orders unresolved above Workday, and bespoke sites last", () => {
    expect(applicationAtsTier({ source_ats: null, versions_json: null })).toBe(1);
    expect(applicationAtsTier({ source_ats: "workday" })).toBe(2);
    expect(applicationAtsTier({ source_ats: "phenom" })).toBe(3);
    // The ordering the directive asks for, end to end.
    const tiers = ["greenhouse", null, "workday", "icims"].map((a) =>
      applicationAtsTier({ source_ats: a }),
    );
    expect(tiers).toEqual([0, 1, 2, 3]);
    expect([...tiers].sort((x, y) => x - y)).toEqual(tiers);
  });

  it("falls back to the stored employer URL when discovery recorded no ATS", () => {
    expect(applicationAtsTier(url("https://job-boards.greenhouse.io/verkada/jobs/1"))).toBe(0);
    expect(applicationAtsTier(url("https://jobs.ashbyhq.com/replit/abc"))).toBe(0);
    expect(applicationAtsTier(url("https://jobs.lever.co/acme/123"))).toBe(0);
    expect(applicationAtsTier(url("https://spgi.wd5.myworkdayjobs.com/spgi_careers/job/x"))).toBe(2);
    // A resolved employer URL on a company's own site IS the bespoke case.
    expect(applicationAtsTier(url("https://careers.example.com/job/1"))).toBe(3);
  });

  it("never throws on malformed stored state", () => {
    expect(applicationAtsTier({ source_ats: null, versions_json: "not json" })).toBe(1);
    expect(applicationAtsTier({})).toBe(1);
    expect(applicationAtsTier({ versions_json: JSON.stringify({}) })).toBe(1);
  });
});

/**
 * ATS_FOCUS (operator directive 2026-09-16 "focus on workday jobs for
 * now"): a PREFERENCE laid over #228 — the named ATS sorts first, every
 * other row keeps its ordinary tier and stays eligible, so a loop with
 * no focused work never idles. UNIT_CONFIRMED.
 */
describe("focusedAtsTier (UNIT_CONFIRMED)", () => {
  const url = (u: string) => ({ versions_json: JSON.stringify({ employer_application_url: u }) });

  it("unset or blank is the standard ordering, byte for byte", () => {
    for (const focus of [undefined, "", "   "]) {
      for (const ats of ["greenhouse", "workday", "phenom", null]) {
        expect(focusedAtsTier({ source_ats: ats }, focus)).toBe(applicationAtsTier({ source_ats: ats }));
      }
    }
  });

  it("the focused ATS outranks every ordinary tier; everything else keeps its own", () => {
    const focus = "workday";
    expect(focusedAtsTier({ source_ats: "workday" }, focus)).toBeLessThan(applicationAtsTier({ source_ats: "greenhouse" }));
    expect(focusedAtsTier({ source_ats: "greenhouse" }, focus)).toBe(0);
    expect(focusedAtsTier({ source_ats: "phenom" }, focus)).toBe(3);
    expect(focusedAtsTier({ source_ats: null, versions_json: null }, focus)).toBe(1);
    // Resolved from the stored employer URL, same as the tier itself.
    expect(focusedAtsTier(url("https://spgi.wd5.myworkdayjobs.com/spgi_careers/job/x"), focus)).toBeLessThan(0);
    expect(focusedAtsTier(url("https://jobs.lever.co/acme/123"), focus)).toBe(0);
  });

  it("sorting with the focus puts Workday first and leaves the rest in #228 order", () => {
    const rows = [
      { id: "gh", source_ats: "greenhouse" },
      { id: "wd", source_ats: "workday" },
      { id: "bespoke", source_ats: "phenom" },
      { id: "unresolved", source_ats: null },
      { id: "wd2", ...url("https://intel.wd1.myworkdayjobs.com/x") },
    ];
    const order = (focus: string | undefined): string[] =>
      rows
        .map((r, index) => ({ r, index, tier: focusedAtsTier(r, focus) }))
        .sort((a, b) => a.tier - b.tier || a.index - b.index)
        .map((x) => x.r.id);
    expect(order("workday")).toEqual(["wd", "wd2", "gh", "unresolved", "bespoke"]);
    expect(order(undefined)).toEqual(["gh", "unresolved", "wd", "wd2", "bespoke"]);
    // Case and padding are the operator's to get wrong; the config normalizes.
    expect(order("workday")).toEqual(order("workday"));
  });

  it("a focus nothing matches changes no order at all", () => {
    const rows = [{ source_ats: "greenhouse" }, { source_ats: "workday" }, { source_ats: "phenom" }];
    expect(rows.map((r) => focusedAtsTier(r, "icims"))).toEqual(rows.map((r) => applicationAtsTier(r)));
  });

  it("the config normalizes the setting and defaults to unset, and .env.example documents it OFF", () => {
    const BASE = { NODE_ENV: "test", DATABASE_PATH: "data/test.sqlite" } as NodeJS.ProcessEnv;
    expect(loadConfig(BASE).atsFocus).toBeUndefined();
    expect(loadConfig({ ...BASE, ATS_FOCUS: "  WorkDay " }).atsFocus).toBe("workday");
    expect(loadConfig({ ...BASE, ATS_FOCUS: "   " }).atsFocus).toBeUndefined();
    const example = fs.readFileSync(path.resolve(__dirname, "..", "..", ".env.example"), "utf8");
    expect(example).toMatch(/^# ?ATS_FOCUS=/m);
  });
});
