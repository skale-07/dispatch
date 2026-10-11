import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ATS_FAMILIES,
  DESKTOP_ATS_ALLOWLIST,
  atsAllowed,
  describeAtsFamilies,
  parseAtsAllowlist,
} from "../../src/ats/shared/atsAllowlist.js";
import {
  SUPPORTED_PLATFORMS,
  SUPPORTED_PLATFORMS_SENTENCE,
} from "../../frontend/src/lib/supportedPlatforms.js";
import { AUTOMATION_RUN_BODY } from "../../frontend/src/lib/automationRun.js";
import { DESKTOP_USER_FLAGS } from "../../src/console/desktopEnv.js";

/**
 * Milestone 35: v1 applies on Greenhouse, Lever, Ashby and Workday only.
 * One list in the engine; everything a person reads must say the same four.
 */
describe("v1 platform scope (UNIT_CONFIRMED)", () => {
  it("the desktop build's list is exactly the four v1 platforms", () => {
    expect([...DESKTOP_ATS_ALLOWLIST]).toEqual(["greenhouse", "lever", "ashby", "workday"]);
    const list = parseAtsAllowlist(DESKTOP_ATS_ALLOWLIST.join(","));
    for (const family of ATS_FAMILIES) {
      expect(atsAllowed(list, family)).toBe(DESKTOP_ATS_ALLOWLIST.includes(family));
    }
    expect(atsAllowed(list, "workable")).toBe(false);
    expect(atsAllowed(list, "generic")).toBe(false);
  });

  it("the app's wording is derived from the same list", () => {
    expect(SUPPORTED_PLATFORMS.map((p) => p.toLowerCase())).toEqual([...DESKTOP_ATS_ALLOWLIST]);
    expect(SUPPORTED_PLATFORMS_SENTENCE).toBe(describeAtsFamilies(DESKTOP_ATS_ALLOWLIST));
  });

  it("the public site names all four and no platform outside the list", () => {
    const site = path.join(process.cwd(), "site");
    const portals = fs.readFileSync(path.join(site, "index.html"), "utf8").match(/class="d-sub">([^<]*Greenhouse[^<]*)</);
    expect(portals?.[1]).toBe("Greenhouse · Lever · Ashby · Workday");
    const pricing = fs.readFileSync(path.join(site, "pricing.html"), "utf8");
    expect(pricing).toContain("Greenhouse, Lever, Ashby &amp; Workday portals");
    for (const page of ["index.html", "pricing.html"]) {
      expect(fs.readFileSync(path.join(site, page), "utf8")).not.toMatch(/Workable/i);
    }
  });
});

/** Milestone 36: a flag a desktop user can turn on must be nameable and requestable. */
describe("JOBRIGHT_MARK_APPLIED_ENABLED reaches a desktop run (UNIT_CONFIRMED)", () => {
  it("is a user flag with plain-language copy, and every user flag has copy", () => {
    expect(DESKTOP_USER_FLAGS).toContain("JOBRIGHT_MARK_APPLIED_ENABLED");
    // desktop.ts touches `window`, so its label table is read as text.
    const labels = fs.readFileSync(path.join(process.cwd(), "frontend", "src", "lib", "desktop.ts"), "utf8");
    for (const flag of DESKTOP_USER_FLAGS) {
      expect(labels, flag).toMatch(new RegExp(`^  ${flag}: \{ label: "[^"]+", detail: "`, "m"));
    }
  });

  it("is opted into by the one automation-run request, so the ceiling alone decides", () => {
    expect(AUTOMATION_RUN_BODY.flags.JOBRIGHT_MARK_APPLIED_ENABLED).toBe(true);
  });
});
