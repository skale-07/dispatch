import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetConfigCache } from "../../src/config/index.js";
import { assertSitemapCrawlAllowed, planSitemapCrawl } from "../../src/sitemap/runCrawl.js";
import { MAX_SITEMAP_CONCURRENCY, MAX_SITEMAP_PAGES } from "../../src/sitemap/crawl.js";
import { applySafeFillEnv, restoreControlledFillEnv, snapshotControlledFillEnv } from "../helpers/fillEnvIsolation.js";

describe("sitemap:crawl gate (UNIT_CONFIRMED)", () => {
  let snapshot: ReturnType<typeof snapshotControlledFillEnv>;
  let previousTtl: string | undefined;
  let previousPace: string | undefined;
  beforeEach(() => {
    snapshot = snapshotControlledFillEnv();
    previousTtl = process.env.SITEMAP_TTL_HOURS;
    previousPace = process.env.JOBRIGHT_PACE_ENABLED;
    delete process.env.JOBRIGHT_PACE_ENABLED;
    applySafeFillEnv();
    resetConfigCache();
  });
  afterEach(() => {
    restoreControlledFillEnv(snapshot);
    if (previousTtl === undefined) delete process.env.SITEMAP_TTL_HOURS;
    else process.env.SITEMAP_TTL_HOURS = previousTtl;
    if (previousPace === undefined) delete process.env.JOBRIGHT_PACE_ENABLED;
    else process.env.JOBRIGHT_PACE_ENABLED = previousPace;
    resetConfigCache();
  });

  it("refuses to run without SITEMAP_CRAWL_ENABLED and names the flag", () => {
    delete process.env.SITEMAP_CRAWL_ENABLED;
    resetConfigCache();
    expect(() => assertSitemapCrawlAllowed()).toThrow(/SITEMAP_CRAWL_ENABLED/);
    process.env.SITEMAP_CRAWL_ENABLED = "false";
    resetConfigCache();
    expect(() => assertSitemapCrawlAllowed()).toThrow(/SITEMAP_CRAWL_ENABLED/);
  });

  it("plans zero_click under DRY_RUN and explore only when DRY_RUN=false, with every cap clamped", () => {
    process.env.DRY_RUN = "true";
    resetConfigCache();
    const plan = planSitemapCrawl({ maxPages: 10_000, concurrency: 99, budgetMinutes: 999, routes: ["/jobs/applied"], seedJobIds: ["AAAAAAAAAAAA1111"] });
    expect(plan.mode).toBe("zero_click");
    expect(plan.max_pages).toBe(MAX_SITEMAP_PAGES);
    // Human pacing (on by default) means one tab; only with pacing off does the concurrency cap apply.
    expect(plan.concurrency).toBe(1);
    expect(plan.human_pace).toMatchObject({ min_ms: 4_000, max_ms: 11_000, max_pages_per_hour: 40 });
    process.env.JOBRIGHT_PACE_ENABLED = "false";
    resetConfigCache();
    expect(planSitemapCrawl({ concurrency: 99 }).concurrency).toBe(MAX_SITEMAP_CONCURRENCY);
    expect(planSitemapCrawl({}).human_pace).toBeNull();
    delete process.env.JOBRIGHT_PACE_ENABLED;
    resetConfigCache();
    expect(plan.budget_minutes).toBe(30);
    expect(plan.seeds).toEqual(["https://jobright.ai/jobs/applied", "https://jobright.ai/jobs/info/aaaaaaaaaaaa1111"]);
    expect(plan.allow_triggers).toEqual(expect.arrayContaining(["feed.card_more_menu", "detail.insider_panel_expander", "any.tab", "header.account_menu"]));
    expect(plan.allow_triggers).not.toContain("onboarding.dismiss");
    expect(plan.deny_names).toMatch(/start email/);
    expect(plan.session_mode).toBe("default");
    process.env.DRY_RUN = "false";
    process.env.SITEMAP_TTL_HOURS = "5";
    resetConfigCache();
    const live = planSitemapCrawl({ cdp: true });
    expect(live.mode).toBe("explore");
    expect(live.session_mode).toBe("CDP_ATTACH");
    expect(live.ttl_hours).toBe(5);
    expect(live.seeds.length).toBeGreaterThanOrEqual(4);
  });
});
