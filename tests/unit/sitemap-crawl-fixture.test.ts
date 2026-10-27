import { describe, expect, it } from "vitest";
import type { BrowserContext, Page } from "playwright";
import { withFixtureHtmlPage } from "../../src/browser/fixtureSession.js";
import { crawlPages, type CrawlReport, type CrawlSeams } from "../../src/sitemap/crawl.js";
import { structuralDigest } from "../../src/sitemap/digest.js";
import { routeKey } from "../../src/sitemap/routes.js";
import type { PageStructure } from "../../src/sitemap/types.js";
import { detailPage, feedPage, JOB_IDS, listPage, loginWallPage } from "../fixtures/sitemap/pages.js";

/**
 * FIXTURE_CONFIRMED: the crawl loop over synthetic jobright.ai pages served
 * by request interception. Every control the crawl must never click reports
 * itself via fetch("/__clicked?…"); the route handler counts those requests.
 */
type Served = { clicked: string[]; requests: string[] };
type Extra = (url: URL) => { status: number; body?: string } | "abort" | null;

/**
 * Routes installed on EVERY context the crawl opens (the fixture browser's
 * implicit context cannot open a second page, so each worker tab gets its
 * own context sharing one `served` ledger).
 */
async function install(ctx: BrowserContext, served: Served, extra: Extra): Promise<void> {
  await ctx.route("https://jobright.ai/**", async (route) => {
    const url = new URL(route.request().url());
    served.requests.push(url.pathname);
    if (url.pathname === "/__clicked") {
      served.clicked.push(url.searchParams.get("name") ?? "?");
      return route.fulfill({ status: 204 });
    }
    const custom = extra(url);
    if (custom === "abort") return route.abort();
    if (custom) return route.fulfill({ status: custom.status, contentType: "text/html", body: custom.body ?? "" });
    let body: string | null = null;
    if (url.pathname === "/jobs/recommend") body = feedPage();
    else if (url.pathname.startsWith("/jobs/info/")) body = detailPage(url.pathname.split("/").pop()!);
    else if (url.pathname === "/jobs/applied") body = listPage("Applied");
    else if (url.pathname === "/jobs/liked") body = listPage("Liked");
    if (body === null) return route.fulfill({ status: 404, contentType: "text/html", body: "<html><body>nope</body></html>" });
    return route.fulfill({ status: 200, contentType: "text/html", body });
  });
}

function harness(page: Page, store: Map<string, PageStructure[]>, extra: Extra = () => null): { served: Served; seams: CrawlSeams } {
  const served: Served = { clicked: [], requests: [] };
  const seams: CrawlSeams = {
    openPage: async () => {
      const ctx = await page.context().browser()!.newContext();
      await install(ctx, served, extra);
      return ctx.newPage();
    },
    isFresh: () => false,
    persist: ({ template, capture }) => {
      const list = store.get(template) ?? [];
      list.push(capture);
      store.set(template, list);
      const digest = structuralDigest(capture);
      return { route_key: routeKey(template, digest), structural_digest: digest, drifted_from: null };
    },
  };
  return { served, seams };
}

const base = (crawlId: string) => ({
  seeds: ["https://jobright.ai/jobs/recommend"],
  maxPages: 20,
  concurrency: 2,
  budgetMs: 60_000,
  politenessMs: 10,
  refresh: true,
  crawlId,
  settleMs: 50,
});

describe("sitemap crawl over fixture pages (FIXTURE_CONFIRMED)", () => {
  it("explore mode opens only allowlisted triggers, inventories denied items, and never clicks a forbidden control", async () => {
    await withFixtureHtmlPage("<html><body>host</body></html>", async (page) => {
      const store = new Map<string, PageStructure[]>();
      const { served, seams } = harness(page, store);
      const report: CrawlReport = await crawlPages({ ...base("c-explore"), mode: "explore" }, seams);
      expect(served.clicked, "forbidden controls clicked").toEqual([]);
      expect(report.stop_reason).toBe("frontier_empty");
      expect(report.pages_failed).toBe(0);
      expect([...store.keys()].sort()).toEqual(["/jobs/applied", "/jobs/info/{id}", "/jobs/liked", "/jobs/recommend"]);
      expect(store.get("/jobs/info/{id}")).toHaveLength(3);
      const digests = new Set(store.get("/jobs/info/{id}")!.map(structuralDigest));
      expect(digests.size).toBe(1);

      const feed = store.get("/jobs/recommend")![0]!;
      expect(report.notes.some((n) => /dismissed onboarding/.test(n))).toBe(true);
      const menu = feed.overlays.find((o) => o.trigger_id === "feed.card_more_menu")!;
      expect(menu.opened).toBe(true);
      expect(menu.closed_by).toBe("escape");
      expect(menu.navigated_away).toBe(false);
      expect(menu.items.map((i) => `${i.name}:${i.policy}`)).toEqual(expect.arrayContaining(["Already Applied:denied", "Remove From List:denied", "Share:denied"]));
      expect(feed.controls.find((c) => /apply with autofill/i.test(c.name))?.policy).toBe("denied");
      expect(feed.class_prefixes).toEqual(expect.arrayContaining(["index_job-card__", "index_job-title__", "index_company-name__"]));
      expect(feed.stable_selectors.some((s) => s.selector === '[class*="index_job-card__"]')).toBe(true);

      const detail = store.get("/jobs/info/{id}")![0]!;
      expect(detail.external_hrefs).toEqual([expect.stringContaining("boards.greenhouse.io/acme/jobs/")]);
      const panel = detail.overlays.find((o) => o.trigger_id === "detail.insider_panel_expander")!;
      expect(panel.opened).toBe(true);
      expect(panel.items.map((i) => `${i.name}:${i.policy}`)).toEqual(expect.arrayContaining(["Start Email:denied", "email:unknown"]));
      expect(detail.controls.find((c) => /apply on company site/i.test(c.name))?.policy).toBe("denied");
      expect(detail.overlays.map((o) => o.trigger_id)).toEqual(expect.arrayContaining(["detail.insider_panel_expander", "any.tab"]));
      expect(detail.overlays.every((o) => !o.navigated_away)).toBe(true);
      expect(detail.auth_state).toBe("ok");
      // The page schema: every posting lays out the same sections in the same order.
      const found = detail.sections.filter((x) => x.found).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      // DOM order: the description REGION is the container here (the fixture's <main> is the job-detail region), so it precedes the title it wraps.
      expect(found.map((x) => x.id)).toEqual(["description", "title", "company", "location", "apply_cta", "resume_tools", "insider_connection", "panel_school"]);
      expect(found.find((x) => x.id === "description")?.selector).toBe('[class*="index_job-detail__"]');
      expect(found.find((x) => x.id === "title")?.selector).toBe('[class*="index_job-title__"]');
      expect(found.find((x) => x.id === "insider_connection")?.label_seen).toBe("Insider Connection");
      expect(detail.sections.find((x) => x.id === "cover_letter")?.found).toBe(false);
      const feedFound = feed.sections.filter((x) => x.found).map((x) => x.id);
      expect(feedFound).toEqual(expect.arrayContaining(["card", "card_title", "card_company", "card_more_menu", "card_apply_cta"]));
      expect(JSON.stringify(detail)).not.toMatch(/<html|<body/);
    });
  }, 90_000);

  it("zero_click mode captures structure but opens nothing and dismisses nothing", async () => {
    await withFixtureHtmlPage("<html><body>host</body></html>", async (page) => {
      const store = new Map<string, PageStructure[]>();
      const { served, seams } = harness(page, store);
      const report = await crawlPages({ ...base("c-zero"), mode: "zero_click", maxPages: 4 }, seams);
      expect(served.clicked).toEqual([]);
      expect(report.notes.some((n) => /dismissed onboarding/.test(n))).toBe(false);
      for (const captures of store.values()) for (const c of captures) expect(c.overlays).toEqual([]);
      expect(store.get("/jobs/recommend")![0]!.controls.length).toBeGreaterThan(3);
      expect(report.stop_reason).toBe("page_cap");
      expect(report.pages_visited).toBe(4);
    });
  }, 90_000);

  it("stops on a login wall without persisting it, and drops a route after the attempt cap", async () => {
    await withFixtureHtmlPage("<html><body>host</body></html>", async (page) => {
      const store = new Map<string, PageStructure[]>();
      const { seams } = harness(page, store, (url) =>
        url.pathname === "/jobs/search" ? "abort" : url.pathname === "/jobs/liked" ? { status: 200, body: loginWallPage() } : null,
      );
      const r1 = await crawlPages({ ...base("c-auth"), mode: "zero_click", seeds: ["https://jobright.ai/jobs/liked"], concurrency: 1 }, seams);
      expect(r1.stop_reason).toBe("auth_lost");
      expect(store.size).toBe(0);
      expect(r1.notes.some((n) => /auth_lost/.test(n))).toBe(true);

      const r2 = await crawlPages({ ...base("c-retry"), mode: "zero_click", seeds: ["https://jobright.ai/jobs/search?value=Acme&searchType=job_title&country=US"], concurrency: 1 }, seams);
      expect(r2.pages_failed).toBe(2);
      expect(r2.pages_visited).toBe(0);
      expect(r2.notes.filter((n) => /attempt \d failed/.test(n))).toHaveLength(2);
      expect(r2.notes.some((n) => /\(dropped\)/.test(n))).toBe(true);
      expect(r2.stop_reason).toBe("frontier_empty");

      const r3 = await crawlPages({ ...base("c-budget"), mode: "zero_click", budgetMs: 1, politenessMs: 0, concurrency: 1, now: (() => { let t = 0; return () => (t += 1_000); })() }, seams);
      expect(r3.stop_reason).toBe("budget");
      expect(r3.pages_visited).toBe(0);
    });
  }, 90_000);
});
