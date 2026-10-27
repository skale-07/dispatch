import path from "node:path";
import { randomUUID } from "node:crypto";
import { getConfig } from "../config/index.js";
import { logger } from "../logging/logger.js";
import { PlaywrightServiceSession } from "../auth/serviceSession.js";
import { closeDatabase, migrate, openDatabase } from "../storage/db/client.js";
import { writeJsonAtomic } from "../storage/atomicJson.js";
import { crawlPages, DEFAULT_POLITENESS_MS, MAX_SITEMAP_BUDGET_MINUTES, MAX_SITEMAP_CONCURRENCY, MAX_SITEMAP_PAGES, type CrawlReport } from "./crawl.js";
import { seedList } from "./routes.js";
import { finishCrawl, insertCrawl, isRouteFresh, upsertRouteCapture } from "./store.js";
import { sitemapClickPolicyV1 } from "./selectors/v1.js";
import { humanPause, humanReadPage, paceProfile, takeJobRightLoadSlot } from "../browser/humanPace.js";
import { jobRightCooldownActive } from "../jobright/botBlock.js";

/**
 * The live entry behind SITEMAP_CRAWL_ENABLED: tabs in the operator's own
 * JobRight session, the store as the sink, one artifact per crawl.
 *
 * DRY_RUN=true (the default) ⇒ zero_click: navigate and capture only.
 * DRY_RUN=false ⇒ explore: allowlisted menus / panels / tabs are opened and
 * closed; nothing else is ever clicked (src/sitemap/selectors/v1.ts).
 */
export type SitemapCrawlCliOptions = {
  maxPages?: number;
  concurrency?: number;
  routes?: string[];
  seedJobIds?: string[];
  cdp?: boolean | string;
  refresh?: boolean;
  budgetMinutes?: number;
  headed?: boolean;
  /** Plan only: print what WOULD run; no browser, no database. */
  dryRunPlan?: boolean;
};

export function assertSitemapCrawlAllowed(): void {
  const cfg = getConfig();
  if (!cfg.sitemapCrawlEnabled) {
    throw new Error(
      "SITEMAP_CRAWL_ENABLED is not enabled: the crawl drives tabs in your signed-in JobRight session. Set it in .env for a guarded run.",
    );
  }
  const cooldown = jobRightCooldownActive();
  if (cooldown) throw new Error(`${cooldown} — the crawl stays closed; clear it with jobright:cooldown --clear once the block is lifted`);
}

export type SitemapCrawlPlan = {
  seeds: string[];
  mode: "zero_click" | "explore";
  max_pages: number;
  concurrency: number;
  budget_minutes: number;
  politeness_ms: number;
  ttl_hours: number;
  session_mode: "CDP_ATTACH" | "default";
  human_pace: { min_ms: number; max_ms: number; max_pages_per_hour: number } | null;
  deny_names: string;
  allow_triggers: string[];
};

export function planSitemapCrawl(opts: SitemapCrawlCliOptions): SitemapCrawlPlan {
  const cfg = getConfig();
  const pace = paceProfile();
  return {
    seeds: seedList({ ...(opts.routes ? { routes: opts.routes } : {}), ...(opts.seedJobIds ? { seedJobIds: opts.seedJobIds } : {}) }),
    mode: cfg.dryRun ? "zero_click" : "explore",
    max_pages: Math.min(opts.maxPages ?? 60, MAX_SITEMAP_PAGES),
    // Human pacing means ONE tab: a person does not read four job pages at once.
    concurrency: pace.enabled ? 1 : Math.min(opts.concurrency ?? 2, MAX_SITEMAP_CONCURRENCY),
    human_pace: pace.enabled ? { min_ms: pace.minMs, max_ms: pace.maxMs, max_pages_per_hour: pace.maxPagesPerHour } : null,
    budget_minutes: Math.min(opts.budgetMinutes ?? 20, MAX_SITEMAP_BUDGET_MINUTES),
    politeness_ms: DEFAULT_POLITENESS_MS,
    ttl_hours: cfg.sitemapTtlHours,
    session_mode: opts.cdp ? "CDP_ATTACH" : "default",
    deny_names: sitemapClickPolicyV1.denyNames.source,
    allow_triggers: sitemapClickPolicyV1.allowTriggers.filter((t) => !t.internal).map((t) => t.id),
  };
}

export async function runSitemapCrawl(opts: SitemapCrawlCliOptions): Promise<{ report: CrawlReport; artifact: string }> {
  assertSitemapCrawlAllowed();
  const cfg = getConfig();
  const plan = planSitemapCrawl(opts);
  const pace = paceProfile();
  const crawlId = `sitemap-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  const session = new PlaywrightServiceSession({
    service: "jobright",
    ...(opts.cdp ? { mode: "CDP_ATTACH" as const } : {}),
    ...(typeof opts.cdp === "string" ? { cdpUrl: opts.cdp } : {}),
    headless: !opts.headed && !opts.cdp,
    slowMoMs: 40,
  });
  const db = openDatabase();
  migrate(db);
  const artifact = path.join(cfg.artifactsDir, "sitemap", `crawl-${crawlId}.json`);
  logger.info("sitemap crawl starting", { service: "sitemap", action: "crawl_begin", metadata: { crawl_id: crawlId, ...plan } });
  try {
    await session.open();
    insertCrawl(db, { crawl_id: crawlId, session_mode: session.mode, mode: plan.mode });
    const report = await crawlPages(
      {
        seeds: plan.seeds,
        maxPages: plan.max_pages,
        concurrency: plan.concurrency,
        budgetMs: plan.budget_minutes * 60_000,
        politenessMs: plan.politeness_ms,
        mode: plan.mode,
        refresh: opts.refresh ?? false,
        crawlId,
        ...(opts.routes?.includes("all") ? { allowUnmapped: true } : {}),
      },
      {
        openPage: (purpose) => session.newPage({ purpose }),
        isFresh: (template) => isRouteFresh(db, template, cfg.sitemapTtlHours),
        persist: ({ url, capture }) => upsertRouteCapture(db, { crawl_id: crawlId, url, capture }),
        onNote: (note) => logger.info("sitemap crawl note", { service: "sitemap", action: "crawl_note", metadata: { crawl_id: crawlId, note } }),
        ...(pace.enabled
          ? {
              pace: {
                takeSlot: () => takeJobRightLoadSlot(pace).ok,
                beforeNavigation: async () => {
                  await humanPause(pace);
                },
                readPage: (page) => humanReadPage(page, pace),
              },
            }
          : {}),
      },
    );
    finishCrawl(db, crawlId, { pages_visited: report.pages_visited, pages_failed: report.pages_failed, stop_reason: report.stop_reason });
    writeJsonAtomic(artifact, { plan, report });
    logger.info("sitemap crawl finished", { service: "sitemap", action: "crawl_end", metadata: { crawl_id: crawlId, stop_reason: report.stop_reason, pages_visited: report.pages_visited, pages_failed: report.pages_failed, artifact } });
    return { report, artifact };
  } finally {
    await session.close().catch(() => undefined);
    closeDatabase(db);
  }
}
