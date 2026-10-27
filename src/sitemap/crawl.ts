import type { Page } from "playwright";
import { capturePageStructure } from "./capture.js";
import { HARVEST_LINKS_FN } from "./captureScript.js";
import { dismissOnboarding, exploreOverlays, type ExploreMode } from "./explore.js";
import { RouteFrontier, type FrontierStats } from "./frontier.js";
import { normalizeToRouteTemplate } from "./routes.js";
import type { CrawlStopReason } from "./store.js";
import type { PageStructure } from "./types.js";

export const MAX_SITEMAP_CONCURRENCY = 4;
export const MAX_SITEMAP_PAGES = 150;
export const MAX_SITEMAP_BUDGET_MINUTES = 30;
export const DEFAULT_POLITENESS_MS = 1_500;
export const MAX_TRIGGERS_PER_PAGE = 6;
const GOTO_TIMEOUT_MS = 45_000;

export type CrawlOptions = {
  seeds: string[];
  maxPages: number;
  concurrency: number;
  budgetMs: number;
  politenessMs: number;
  mode: ExploreMode;
  refresh: boolean;
  crawlId: string;
  settleMs?: number;
  allowUnmapped?: boolean;
  now?: () => number;
};

export type PersistResult = { route_key: string; structural_digest: string; drifted_from: string | null };

/**
 * Human pacing (src/browser/humanPace.ts): a slot per page load (false =
 * the hourly cap is spent, stop with "budget"), a pause before each
 * navigation, and a read of the page before it is captured.
 */
export type CrawlPace = {
  takeSlot: () => boolean;
  beforeNavigation: () => Promise<void>;
  readPage: (page: Page) => Promise<void>;
};

/** What the crawler needs from the outside: a tab, the store, and nothing else. */
export type CrawlSeams = {
  openPage: (purpose: string) => Promise<Page>;
  isFresh: (template: string) => boolean;
  persist: (input: { url: string; template: string; capture: PageStructure }) => PersistResult;
  onNote?: (note: string) => void;
  pace?: CrawlPace;
};

export type CrawlReport = {
  crawl_id: string;
  mode: ExploreMode;
  started_at: string;
  finished_at: string;
  pages_visited: number;
  pages_failed: number;
  pages_skipped_fresh: number;
  routes: Array<{ template: string; url: string; digest: string; route_key: string; drifted_from: string | null; overlays: number; navigated_away: boolean }>;
  stop_reason: CrawlStopReason;
  frontier: FrontierStats;
  notes: string[];
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * The crawl loop (testable core; no session, no flag, no database). N tabs
 * share one frontier and one politeness clock; every loop is capped.
 */
export async function crawlPages(opts: CrawlOptions, seams: CrawlSeams): Promise<CrawlReport> {
  const now = opts.now ?? Date.now;
  const startedAt = now();
  const deadline = startedAt + Math.min(opts.budgetMs, MAX_SITEMAP_BUDGET_MINUTES * 60_000);
  const maxPages = Math.min(opts.maxPages, MAX_SITEMAP_PAGES);
  const frontier = new RouteFrontier(opts.seeds, {
    maxPages,
    maxUnmapped: 10,
    ...(opts.allowUnmapped ? { allowUnmapped: true } : {}),
  });
  const report: CrawlReport = {
    crawl_id: opts.crawlId,
    mode: opts.mode,
    started_at: new Date(startedAt).toISOString(),
    finished_at: "",
    pages_visited: 0,
    pages_failed: 0,
    pages_skipped_fresh: 0,
    routes: [],
    stop_reason: "frontier_empty",
    frontier: frontier.stats(),
    notes: [],
  };
  const note = (n: string): void => {
    report.notes.push(n);
    seams.onNote?.(n);
  };
  let stop: CrawlStopReason | null = null;
  let nextNavigationAt = startedAt;

  const processOne = async (page: Page, url: string, template: string): Promise<void> => {
    const wait = nextNavigationAt - now();
    nextNavigationAt = Math.max(now(), nextNavigationAt) + opts.politenessMs;
    if (wait > 0) await sleep(wait);
    await seams.pace?.beforeNavigation();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: GOTO_TIMEOUT_MS });
    await page.waitForTimeout(opts.settleMs ?? 1_500);
    await seams.pace?.readPage(page);
    const landed = normalizeToRouteTemplate(page.url(), { allowUnmapped: true });
    const dismissed = await dismissOnboarding(page, opts.mode);
    if (dismissed.length > 0) note(`${template}: dismissed onboarding overlay(s) ${dismissed.join(" / ")}`);
    const capture = await capturePageStructure(page, template);
    if (capture.auth_state !== "ok") {
      stop = capture.auth_state === "checkpoint" ? "checkpoint" : "auth_lost";
      note(`${template}: ${capture.auth_state} at ${page.url()}; crawl stopped, nothing persisted for it`);
      return;
    }
    if (landed.template !== template) note(`${template}: landed on ${landed.template} (${page.url()})`);
    capture.overlays = await exploreOverlays(page, template, opts.mode, { maxTriggers: MAX_TRIGGERS_PER_PAGE, settleMs: 1_500 });
    const navigatedAway = capture.overlays.some((o) => o.navigated_away);
    const persisted = seams.persist({ url, template, capture });
    report.routes.push({ template, url, digest: persisted.structural_digest, route_key: persisted.route_key, drifted_from: persisted.drifted_from, overlays: capture.overlays.length, navigated_away: navigatedAway });
    if (persisted.drifted_from) note(`${template}: structural digest changed (was ${persisted.drifted_from})`);
    if (!navigatedAway) {
      const links = (await page.evaluate(`(${HARVEST_LINKS_FN})()`).catch(() => [])) as string[];
      for (const link of links) frontier.push(link, url);
    }
  };

  const worker = async (index: number): Promise<void> => {
    const page = await seams.openPage(`sitemap-worker-${index}`);
    page.on("popup", (popup) => {
      note(`popup opened by ${page.url()} closed immediately`);
      popup.close().catch(() => undefined);
    });
    try {
      while (stop === null) {
        if (now() > deadline) {
          if (frontier.pending() > 0 || !frontier.idle()) stop = "budget";
          break;
        }
        const item = frontier.next();
        if (!item) {
          if (frontier.idle()) break;
          await sleep(100);
          continue;
        }
        if (!opts.refresh && seams.isFresh(item.template)) {
          report.pages_skipped_fresh += 1;
          frontier.done(item.url);
          continue;
        }
        if (seams.pace && !seams.pace.takeSlot()) {
          note(`${item.template}: hourly JobRight page-load cap reached; crawl stops here (human pacing)`);
          frontier.retry(item.url);
          stop = "budget";
          break;
        }
        try {
          await processOne(page, item.url, item.template);
          frontier.done(item.url);
          report.pages_visited += 1;
        } catch (err) {
          report.pages_failed += 1;
          const msg = err instanceof Error ? err.message.split("\n")[0] : String(err);
          const retried = frontier.retry(item.url);
          note(`${item.template} attempt ${item.attempt} failed: ${msg}${retried ? " (re-queued)" : " (dropped)"}`);
        }
      }
    } finally {
      await page.close().catch(() => undefined);
    }
  };

  const n = Math.max(1, Math.min(opts.concurrency, MAX_SITEMAP_CONCURRENCY));
  const results = await Promise.allSettled(Array.from({ length: n }, (_, i) => worker(i)));
  for (const r of results) {
    if (r.status === "rejected") {
      stop = stop ?? "concurrency_error";
      note(`worker failed: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
    }
  }
  const stats = frontier.stats();
  report.frontier = stats;
  report.stop_reason = stop ?? ((stats.rejected.page_cap ?? 0) > 0 ? "page_cap" : "frontier_empty");
  report.finished_at = new Date(now()).toISOString();
  return report;
}
