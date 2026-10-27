import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { jobrightSelectorsV1 } from "../../src/jobright/selectors/v1.js";
import { sitemapExportSchema, type SitemapExportFile } from "../../src/sitemap/schema.js";
import { compareRegistryToSitemap, cssStems, exactNamePattern, REGISTRY_EXPECTATIONS } from "../../src/sitemap/drift.js";

const sample = (): SitemapExportFile =>
  sitemapExportSchema.parse(JSON.parse(fs.readFileSync(path.join(process.cwd(), "tests", "fixtures", "sitemap", "sitemap.sample.json"), "utf8")));

function get(obj: unknown, dotted: string): unknown {
  return dotted.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), obj);
}

describe("selector drift guard (UNIT_CONFIRMED, propose-only)", () => {
  it("every registry expectation names a real registry entry (structural pact)", () => {
    for (const e of REGISTRY_EXPECTATIONS) {
      if (e.key.startsWith("jobFeed.ts:")) continue;
      expect(get(jobrightSelectorsV1, e.key.endsWith(".name") ? e.key.slice(0, -5) : e.key), e.key).toBeDefined();
    }
    expect(cssStems('.job-card-flag-classname, [class*="index_job-card__"]')).toEqual(["index_job-card__", "job-card-flag-classname"]);
    expect(cssStems('[class*="job-more-button"] .ant-dropdown-trigger, [aria-label="more-options"], img[alt="more-options"]')).toEqual(["job-more-button", "ant-dropdown-trigger"]);
  });

  it("a renamed prefix is exactly one missing check with a nearest-neighbour proposal; an uncrawled route is never drift", () => {
    const map = sample();
    const feed = map.routes.find((r) => r.route_template === "/jobs/recommend")!;
    feed.stable_prefix_selectors = ['[class*="index_job-card-v2__"]', '[class*="index_job-title__"]', '[class*="index_company-name__"]', '[class*="index_primary-location__"]', '[class*="index_job-more-button__"]'];
    const report = compareRegistryToSitemap(map, REGISTRY_EXPECTATIONS.filter((e) => e.route === "/jobs/recommend" || e.route === "/orion-ish"));
    const missing = report.checks.filter((c) => c.status === "missing");
    expect(missing.map((c) => c.key)).toEqual(["feed.jobCard"]);
    expect(report.ok).toBe(false);
    expect(report.proposals).toHaveLength(1);
    expect(report.proposals[0]).toMatchObject({ registry_key: "feed.jobCard", proposed_css: '[class*="index_job-card-v2__"]', confidence: "low", validation_level: "UNVERIFIED" });
    expect(report.checks.find((c) => c.key === "feed.applyWithAutofillRole")?.status).toBe("present");
    expect(report.checks.find((c) => c.key === "feed.alreadyAppliedMenuItem")?.status).toBe("present");
    expect(report.checks.filter((c) => c.key.startsWith("jobFeed.ts:")).every((c) => c.status === "present")).toBe(true);

    const noDetail = { ...sample(), routes: sample().routes.filter((r) => r.route_template !== "/jobs/info/{id}") };
    const r2 = compareRegistryToSitemap(noDetail);
    expect(r2.checks.filter((c) => c.route_template === "/jobs/info/{id}").every((c) => c.status === "route_not_crawled")).toBe(true);
    expect(r2.checks.filter((c) => c.route_template === "/jobs/info/{id}").some((c) => c.status === "missing")).toBe(false);
  });

  it("a renamed control name proposes an exact pattern from the crawl's own name", () => {
    const map = sample();
    const detail = map.routes.find((r) => r.route_template === "/jobs/info/{id}")!;
    detail.controls = detail.controls.map((c) => (c.name === "APPLY WITH AUTOFILL" ? { ...c, name: "Autofill my application (beta)" } : c));
    const report = compareRegistryToSitemap(map, REGISTRY_EXPECTATIONS.filter((e) => e.key === "jobDetail.applyWithAutofill"));
    expect(report.checks[0]?.status).toBe("missing");
    expect(report.proposals[0]).toMatchObject({ registry_key: "jobDetail.applyWithAutofill", proposed_name_pattern: exactNamePattern("Autofill my application (beta)"), proposed_css: '[class*="index_apply-button__"]' });
    expect(new RegExp(exactNamePattern("Autofill my application (beta)").slice(1, -2), "i").test("autofill my application (beta)")).toBe(true);
  });

  it("the sample map lists exactly what it lacks against the live registry, with no spurious neighbours", () => {
    const report = compareRegistryToSitemap(sample());
    expect(report.checks.filter((c) => c.status === "missing").map((c) => c.key)).toEqual([
      "feed.companyName",
      "feed.primaryLocation",
      "feed.jobMoreTrigger",
      "jobDetail.copyCoverLetter",
      "contacts.findFromYourSchool",
      "contacts.beyondYourNetwork",
      "jobFeed.ts:index_company-name__",
      "jobFeed.ts:index_primary-location__",
    ]);
    expect(report.proposals).toEqual([]);
  });
});
