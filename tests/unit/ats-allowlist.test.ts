import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ATS_FAMILIES, atsAllowed, DESKTOP_ATS_ALLOWLIST, parseAtsAllowlist } from "../../src/ats/shared/atsAllowlist.js";

/**
 * Which ATS families a build applies through at all (operator, 2026-10-03:
 * the first desktop release targets only the families it fills comfortably).
 * UNIT_CONFIRMED. Pinned: unset means everything; a typo refuses rather
 * than widens; the desktop list is exactly the four; the pipeline marks a
 * posting on any other family UNSUPPORTED_ATS before a page is opened and
 * raises no review item for it.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

describe("the ATS allowlist (UNIT_CONFIRMED)", () => {
  it("unset means every family, generic included", () => {
    for (const raw of [undefined, "", "   "]) {
      const list = parseAtsAllowlist(raw);
      expect(list).toBeUndefined();
      for (const ats of ATS_FAMILIES) expect(atsAllowed(list, ats), ats).toBe(true);
    }
  });

  it("names are normalised, and only the named families pass", () => {
    const list = parseAtsAllowlist(" Greenhouse, lever ,WORKDAY,, ");
    expect([...(list ?? [])].sort()).toEqual(["greenhouse", "lever", "workday"]);
    expect(atsAllowed(list, "greenhouse")).toBe(true);
    expect(atsAllowed(list, "generic")).toBe(false);
    expect(atsAllowed(list, "ashby")).toBe(false);
  });

  it("a name that is not a family refuses to start rather than quietly allowing everything", () => {
    expect(() => parseAtsAllowlist("greenhouse,grenhouse")).toThrow(/does not know: grenhouse/);
    expect(() => parseAtsAllowlist("all")).toThrow(/does not know: all/);
  });

  it("the desktop build's list is the four families with a deterministic filler, and the engine reads it", () => {
    expect([...DESKTOP_ATS_ALLOWLIST]).toEqual(["greenhouse", "lever", "ashby", "workday"]);
    expect(DESKTOP_ATS_ALLOWLIST).not.toContain("generic");
    expect(DESKTOP_ATS_ALLOWLIST).not.toContain("workable");
    const env = read("src/config/env.ts");
    expect(env).toContain('ATS_ALLOWLIST: z.string().default(""),');
    expect(env).toContain("atsAllowlist: parseAtsAllowlist(parsed.ATS_ALLOWLIST),");
    const desktop = read("src/console/desktopEnv.ts");
    expect(desktop).toContain('env["ATS_ALLOWLIST"] = DESKTOP_ATS_ALLOWLIST.join(",");');
  });

  it("the pipeline marks a posting on another family UNSUPPORTED_ATS as soon as the URL says which it is, with no review item", () => {
    const pipeline = read("src/pipeline/runPipeline.ts");
    const at = pipeline.indexOf("if (!atsAllowed(getConfig().atsAllowlist, detected.ats)) {");
    expect(at).toBeGreaterThan(0);
    // right after the URL is recognised, before ATS_DETECTION is entered
    expect(at).toBeGreaterThan(pipeline.indexOf("const detected = detectAtsFromUrl(url);"));
    expect(at).toBeLessThan(pipeline.indexOf('reason: `pipeline: ${detected.ats} URL validated`'));
    const end = pipeline.indexOf("not in this build's ATS allowlist`, stop: \"review\" };", at);
    expect(end).toBeGreaterThan(at);
    const branch = pipeline.slice(at, end);
    expect(branch).toContain('nextState: "UNSUPPORTED_ATS"');
    expect(branch).not.toContain("upsertOpenReviewItem");
  });
});
