import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sitemapAnnotationsSchema, sitemapExportSchema } from "../../src/sitemap/schema.js";
import { buildJobRightSiteHints, chooseAgentStartUrl, routeHoldsNoForm } from "../../src/sitemap/siteHints.js";
import { renderSupervisorHandoffBlock, SUPERVISOR_HANDOFF_MAX_CHARS } from "../../src/sitemap/supervisorHandoff.js";
import { findRoute } from "../../src/sitemap/read.js";

const FIX = path.join(process.cwd(), "tests", "fixtures", "sitemap");
const sitemap = sitemapExportSchema.parse(JSON.parse(fs.readFileSync(path.join(FIX, "sitemap.sample.json"), "utf8")));
const annotations = sitemapAnnotationsSchema.parse(JSON.parse(fs.readFileSync(path.join(FIX, "annotations.sample.json"), "utf8")));
const JOB = "https://jobright.ai/jobs/info/6a76b1c2d3e4f5061728394a";
const NOW = new Date("2026-10-20T00:00:00.000Z");
const isAts = (u: string): boolean => /greenhouse\.io|lever\.co|ashbyhq\.com|myworkdayjobs/.test(u);

describe("phase C site hints (UNIT_CONFIRMED)", () => {
  it("builds hints from the reviewed annotation for a mapped job page", () => {
    const { hints, note } = buildJobRightSiteHints({ sitemap, annotations, startUrl: JOB, now: NOW });
    expect(hints).toMatchObject({ route_template: "/jobs/info/{id}", captured_at: "2026-10-17T03:50:00.000Z" });
    expect(hints!.text).toMatch(/^You are on a JobRight posting page/);
    expect(hints!.text.length).toBeLessThanOrEqual(2400);
    expect(note).toMatch(/agent task carries \/jobs\/info\/\{id\} hints/);
  });

  it("withholds hints when the map is missing, the route unmapped, the capture stale, or the annotation predates the digest", () => {
    // Every case names its clock: the fixture's capture is dated, and a case
    // left on the real clock turned stale 45 days after it was written.
    expect(buildJobRightSiteHints({ sitemap: null, annotations, startUrl: JOB, now: NOW }).hints).toBeNull();
    expect(buildJobRightSiteHints({ sitemap, annotations, startUrl: "https://boards.greenhouse.io/acme/jobs/1", now: NOW }).hints).toBeNull();
    expect(buildJobRightSiteHints({ sitemap, annotations, startUrl: "https://jobright.ai/orion", now: NOW }).note).toMatch(/no reviewed annotation/);
    const stale = buildJobRightSiteHints({ sitemap, annotations, startUrl: JOB, now: new Date("2027-01-01T00:00:00.000Z") });
    expect(stale.hints).toBeNull();
    expect(stale.note).toMatch(/stale/);
    const moved = { ...annotations, annotations: annotations.annotations.map((a) => ({ ...a, crawl_digest: "ffffffffffffffff" })) };
    expect(buildJobRightSiteHints({ sitemap, annotations: moved, startUrl: JOB, now: NOW }).note).toMatch(/predates/);
  });

  it("moves the agent start off jobright.ai only for an ATS-known link when the job page holds no form", () => {
    const route = findRoute(sitemap, JOB);
    expect(routeHoldsNoForm(route)).toBe(true);
    const moved = chooseAgentStartUrl({ startUrl: JOB, candidateLinks: ["https://boards.greenhouse.io/acme/jobs/1"], route, isAtsKnown: isAts });
    expect(moved).toMatchObject({ startUrl: "https://boards.greenhouse.io/acme/jobs/1", moved: true });
    expect(moved.note).toMatch(/moved off jobright\.ai to boards\.greenhouse\.io/);
    expect(chooseAgentStartUrl({ startUrl: JOB, candidateLinks: ["https://careers.acme.com/apply"], route, isAtsKnown: isAts }).moved).toBe(false);
    expect(chooseAgentStartUrl({ startUrl: JOB, candidateLinks: ["https://jobright.ai/jobs/info/other"], route, isAtsKnown: () => true }).moved).toBe(false);
    expect(chooseAgentStartUrl({ startUrl: "https://careers.acme.com/apply", candidateLinks: ["https://boards.greenhouse.io/x"], route, isAtsKnown: isAts }).moved).toBe(false);
    expect(chooseAgentStartUrl({ startUrl: JOB, candidateLinks: ["https://boards.greenhouse.io/x"], route: null, isAtsKnown: isAts }).moved).toBe(false);
    const withForm = { ...route!, controls: [...route!.controls, { role: "textbox", name: "First name", allowed_click: false, policy: "unknown" as const }] };
    expect(chooseAgentStartUrl({ startUrl: JOB, candidateLinks: ["https://boards.greenhouse.io/x"], route: withForm, isAtsKnown: isAts }).moved).toBe(false);
  });

  it("renders a byte-stable supervisor handoff block under the size cap, or null without a map", () => {
    const a = renderSupervisorHandoffBlock(annotations);
    const b = renderSupervisorHandoffBlock(annotations);
    expect(a).toBe(b);
    expect(a!.length).toBeLessThanOrEqual(SUPERVISOR_HANDOFF_MAX_CHARS);
    expect(a).toContain("JobRight handoff");
    expect(a).toContain("[interstitial]");
    expect(renderSupervisorHandoffBlock(null)).toBeNull();
  });
});
